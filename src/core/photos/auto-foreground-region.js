/**
 * @fileoverview 通用离线实拍前景增强（auto-foreground）的**标签精修与结构审计层**。
 *
 * 这一层只处理「已经有一张代价图和一个初始标签」之后的纯几何/图论工作：
 *   · `buildUnary`  把颜色模型代价 + 空间先验合成逐像素一元能量；
 *   · `refineLabels` 用边缘感知的 Potts 势做 ICM 迭代（颜色相近的邻居才互相拉扯，
 *                    所以零件与桌面的接缝不会被抹平，细翼与内部透景孔也不会被糊掉）；
 *   · `labelComponents` / `pruneComponents` 去掉孤立噪点，但**保护**与主体连通的细长结构；
 *   · `holeStats` 统计"被前景包围的背景窗"，用于报告「内部孔洞是否保留」，**绝不回填**；
 *   · `auditMask` 产出可信度证据（边界是否压在真实边缘上、环带有没有被误判、主体框有没有切到模型）。
 *
 * 不做的事：不填洞、不做开闭环腐蚀（会吃细翼）、不按尺寸/文件名/模型类型分支。
 */

/** 精修层版本：任何改变标签决策口径的修改 +1。 */
export const AF_REGION_VERSION = 'af-region/2';

/** 邻域权重的高斯尺度（Lab ΔE）。取 8 是"同一颗零件的明暗抖动"量级：
 *  同色零件内部的亮度起伏远小于 8，跨零件/跨背景的边界通常远大于 8。 */
export const AF_PAIRWISE_SIGMA = 8;

/**
 * 合成逐像素一元能量（越小越倾向该类）。
 *
 * ## 约定铁律（历史 bug，勿回退）
 * `gmmCostMap` 返回的是 **−log 似然**：越小 = 越像该模型。所以
 *   · 标为**前景**的代价必须来自 `fgCost`（像前景 → 代价小）；
 *   · 标为**背景**的代价必须来自 `bgCost`；
 *   · `bgPrior`（屏障证据："从背景种子廉价可达"）是**偏背景**的，只能加到**前景代价**上。
 * 曾经这里写反了（`eFg = bgCost`、`eBg = fgCost - bgPrior`），语义上等于"越像背景越判前景"：
 * 120×100 合成图实测与真值一致率 **0/12000**（正确约定 12000/12000）；实拍上表现为掩膜
 * 几乎全空（17 张前景占比 0.1%~13%，与人工掩膜 IoU 仅 0.03~0.25）。
 *
 * @param {object} p
 * @param {number} p.n 像素数
 * @param {Float32Array} p.bgCost 背景模型代价（gmmCostMap 结果，越小越像背景）
 * @param {Float32Array} p.fgCost 前景模型代价（越小越像前景）
 * @param {Float32Array} p.bgPrior 逐像素的"偏背景"强度（≥0；由屏障图生成，见 auto-foreground.js）
 * @param {Uint8Array} p.core 核心区（框内中心）
 * @param {{corePrior:number, clip:number}} p.priors
 * @returns {{eFg: Float32Array, eBg: Float32Array}} 前景/背景各自的能量
 */
export function buildUnary({ n, bgCost, fgCost, bgPrior, core, priors }) {
  const { corePrior, clip } = priors;
  const eFg = new Float32Array(n);
  const eBg = new Float32Array(n);
  const clamp = (v) => (v > clip ? clip : (v < 0 ? 0 : v));
  for (let i = 0; i < n; i++) {
    let fg = fgCost[i] + bgPrior[i];        // 像前景 = 便宜；屏障说"从背景容易走到" = 贵
    const bg = bgCost[i];                   // 像背景 = 便宜
    if (core[i]) fg -= corePrior;           // 框中心弱偏前景（只用来打破平局）
    eFg[i] = clamp(fg);
    eBg[i] = clamp(bg);
  }
  return { eFg, eBg };
}

/** 2×2 池化降采样（Lab + 一元能量）。用于先在粗网格上收敛，再回细网格精修：
 *  细网格直接从粗解起步，ICM 的初始值好得多，迭代次数可以少一半。 */
export function poolHalf({ lab, eFg, eBg, w, h }) {
  const w2 = Math.max(1, w >> 1);
  const h2 = Math.max(1, h >> 1);
  const lab2 = new Float64Array(w2 * h2 * 3);
  const fg2 = new Float32Array(w2 * h2);
  const bg2 = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      const o = y * w2 + x;
      const src = [(2 * y) * w + 2 * x, (2 * y) * w + 2 * x + 1, (2 * y + 1) * w + 2 * x, (2 * y + 1) * w + 2 * x + 1];
      let L = 0, A = 0, B = 0, fg = 0, bg = 0, cnt = 0;
      for (const i of src) {
        if (i >= w * h) continue;
        L += lab[i * 3]; A += lab[i * 3 + 1]; B += lab[i * 3 + 2];
        fg += eFg[i]; bg += eBg[i]; cnt++;
      }
      lab2[o * 3] = L / cnt; lab2[o * 3 + 1] = A / cnt; lab2[o * 3 + 2] = B / cnt;
      fg2[o] = fg / cnt; bg2[o] = bg / cnt;
    }
  }
  return { lab: lab2, eFg: fg2, eBg: bg2, w: w2, h: h2 };
}

/** 最近邻上采样标签（粗网格 → 细网格）。 */
export function upsampleLabels(labels, w2, h2, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(h2 - 1, (y * h2 / h) | 0);
    for (let x = 0; x < w; x++) {
      const sx = Math.min(w2 - 1, (x * w2 / w) | 0);
      out[y * w + x] = labels[sy * w2 + sx];
    }
  }
  return out;
}

/**
 * 边缘感知 ICM（iterated conditional modes）精修。
 *
 * 能量：E(x) = Σ_i U_i(l_i) + λ Σ_{i~j} w_ij [l_i ≠ l_j]，
 *       w_ij = exp(−‖Lab_i − Lab_j‖² / (2σ²))。
 * w_ij 只在颜色相近的相邻像素之间接近 1，跨过真实边界时接近 0——这就是「边界不被糊掉」
 * 与「细翼不被吃掉」的来源：翼尖两侧是零件色与背景色，w_ij≈0，标签由一元能量决定。
 *
 * 逐像素坐标下降（光栅 + 反向交替扫描），返回新的标签数组（就地修改传入数组）。
 */
export function refineLabels(labels, {
  lab, w, h, eFg, eBg, sigma = AF_PAIRWISE_SIGMA, lambda = 1.15, passes = 6,
}) {
  const n = w * h;
  const twoSigma2 = 2 * sigma * sigma;
  for (let p = 0; p < passes; p++) {
    const reverse = (p & 1) === 1;
    for (let k = 0; k < n; k++) {
      const i = reverse ? n - 1 - k : k;
      const x = i % w;
      const y = (i - x) / w;
      let costFg = eFg[i];
      let costBg = eBg[i];
      const L = lab[i * 3], A = lab[i * 3 + 1], B = lab[i * 3 + 2];
      const consider = (j) => {
        const dl = L - lab[j * 3], da = A - lab[j * 3 + 1], db = B - lab[j * 3 + 2];
        const wt = lambda * Math.exp(-(dl * dl + da * da + db * db) / twoSigma2);
        if (labels[j]) costBg += wt; else costFg += wt;
      };
      if (x > 0) consider(i - 1);
      if (x < w - 1) consider(i + 1);
      if (y > 0) consider(i - w);
      if (y < h - 1) consider(i + w);
      const next = costFg < costBg ? 1 : 0;
      if (next !== labels[i]) labels[i] = next;
    }
  }
  return labels;
}

/**
 * 连通分量标注（4 邻域）。返回 `{ ids, comps }`：
 *   ids[i]  0 = 背景，>0 = 分量号（1 起）；
 *   comps[] { id, size, minX, minY, maxX, maxY, thin }（thin = 包围盒短边 ≤ 3 px 的细长结构）
 */
export function labelComponents(mask, w, h) {
  const n = w * h;
  const ids = new Int32Array(n);
  const comps = [];
  const queue = new Int32Array(n);
  let next = 0;
  for (let s = 0; s < n; s++) {
    if (!mask[s] || ids[s]) continue;
    const id = ++next;
    let qh = 0, qt = 0;
    queue[qt++] = s; ids[s] = id;
    let size = 0, minX = w, minY = h, maxX = 0, maxY = 0;
    while (qh < qt) {
      const c = queue[qh++];
      size++;
      const x = c % w;
      const y = (c - x) / w;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x > 0 && mask[c - 1] && !ids[c - 1]) { ids[c - 1] = id; queue[qt++] = c - 1; }
      if (x < w - 1 && mask[c + 1] && !ids[c + 1]) { ids[c + 1] = id; queue[qt++] = c + 1; }
      if (y > 0 && mask[c - w] && !ids[c - w]) { ids[c - w] = id; queue[qt++] = c - w; }
      if (y < h - 1 && mask[c + w] && !ids[c + w]) { ids[c + w] = id; queue[qt++] = c + w; }
    }
    comps.push({ id, size, minX, minY, maxX, maxY, thin: Math.min(maxX - minX + 1, maxY - minY + 1) <= 3 });
  }
  return { ids, comps };
}

/**
 * 去噪：只删「小且不与主体相连」的碎块。
 *
 * 判据刻意保守：
 *   · 最大分量永远保留（细翼通常与它连通，因此天然受保护）；
 *   · 其余分量要求 size ≥ max(minAbs, totalFg × minShare)，否则删除；
 *   · **细长结构（thin）的门槛减半**——真实模型上的天线/翼尖/单排凸点在投影里就是 1~3 px 粗，
 *     一律按面积删会把它们清掉，那正是本模块要避免的"细翼丢失"。
 * 返回 `{ removed, removedPixels, kept }`。
 */
export function pruneComponents(mask, w, h, { minAbs = 24, minShare = 0.02 } = {}) {
  const { ids, comps } = labelComponents(mask, w, h);
  if (!comps.length) return { removed: 0, removedPixels: 0, kept: 0 };
  let totalFg = 0;
  let maxSize = 0;
  for (const c of comps) { totalFg += c.size; if (c.size > maxSize) maxSize = c.size; }
  const cut = Math.max(minAbs, totalFg * minShare);
  let removed = 0, removedPixels = 0, kept = 0;
  for (const c of comps) {
    const isMain = c.size === maxSize;
    const limit = c.thin ? cut * 0.5 : cut;
    const drop = !isMain && c.size < limit;
    if (drop) { removed++; removedPixels += c.size; }
    else kept++;
    if (drop) {
      for (let i = 0; i < ids.length; i++) if (ids[i] === c.id) mask[i] = 0;
    }
  }
  return { removed, removedPixels, kept };
}

/**
 * 内部孔洞统计：只统计「被前景完全包围、不与画面边界连通」的背景区。
 * 本模块**永远不会回填**这些区域——笼状/镂空模型（灯笼、桁架、四翼间空隙）靠它们才算对轮廓。
 */
export function holeStats(mask, w, h) {
  const n = w * h;
  const seen = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qh = 0, qt = 0;
  const push = (i) => { if (!mask[i] && !seen[i]) { seen[i] = 1; queue[qt++] = i; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { push(y * w); push(y * w + w - 1); }
  while (qh < qt) {
    const c = queue[qh++];
    const x = c % w;
    const y = (c - x) / w;
    if (x > 0) push(c - 1);
    if (x < w - 1) push(c + 1);
    if (y > 0) push(c - w);
    if (y < h - 1) push(c + w);
  }
  let holes = 0, holePixels = 0, largest = 0;
  const localSeen = new Uint8Array(n);
  for (let s = 0; s < n; s++) {
    if (mask[s] || seen[s] || localSeen[s]) continue;
    let a = 0, b = 0;
    queue[b++] = s; localSeen[s] = 1;
    while (a < b) {
      const c = queue[a++];
      const x = c % w;
      const y = (c - x) / w;
      const step = (j) => { if (!mask[j] && !seen[j] && !localSeen[j]) { localSeen[j] = 1; queue[b++] = j; } };
      if (x > 0) step(c - 1);
      if (x < w - 1) step(c + 1);
      if (y > 0) step(c - w);
      if (y < h - 1) step(c + w);
    }
    if (b >= 8) { holes++; holePixels += b; if (b > largest) largest = b; }
  }
  return { holes, holePixels, largest, ratio: holePixels / n };
}

/** 两张同尺寸掩膜的 IoU（都按 0/非 0 处理；空集返回 null，不做 0/0 伪装）。 */
export function maskIoU(a, b) {
  if (!a || !b || a.length !== b.length) return null;
  let inter = 0, union = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ? 1 : 0;
    const vb = b[i] ? 1 : 0;
    if (va && vb) inter++;
    if (va || vb) union++;
  }
  return union ? inter / union : null;
}

/**
 * 掩膜可信度审计（纯诊断，不改变掩膜）。
 *
 * 返回的证据与它回答的问题：
 *   boundaryEdgeRatio —— 掩膜边界处的平均梯度 / 全图平均梯度。≈1 说明「边界落在没有边界的地方」
 *                         （分不清零件与背景），显著 > 1 才说明轮廓压在真实边缘上。
 *   ringLeak          —— 环带（框外背景）被判成前景的比例。应当接近 0；高了说明背景模型覆盖不住。
 *   rectEdgeFg        —— 主体框四条边上被判为前景的比例。高了说明粗框把模型切断了（裁切嫌疑）。
 *   borderFg          —— 画面边缘被判为前景的比例（模型出画）。
 *   fgRatio           —— 前景占比（工作分辨率）。
 */
export function auditMask({ mask, gradient, w, h, rect, ring }) {
  const n = w * h;
  let fg = 0, ringFg = 0, ringTotal = 0, borderFg = 0, borderTotal = 0;
  for (let i = 0; i < n; i++) {
    if (mask[i]) fg++;
    if (ring[i]) { ringTotal++; if (mask[i]) ringFg++; }
  }
  const by = Math.max(1, Math.round(h * 0.02));
  const bx = Math.max(1, Math.round(w * 0.02));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x >= bx && x < w - bx && y >= by && y < h - by) continue;
      borderTotal++;
      if (mask[y * w + x]) borderFg++;
    }
  }
  // 边界像素：前景且 4 邻域里有背景
  let bCount = 0, bEdge = 0, gSum = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      const edge = (x === 0 || !mask[i - 1]) || (x === w - 1 || !mask[i + 1])
        || (y === 0 || !mask[i - w]) || (y === h - 1 || !mask[i + w]);
      if (!edge) continue;
      bCount++; bEdge += gradient[i];
    }
  }
  let gTotal = 0;
  for (let i = 0; i < n; i++) gTotal += gradient[i];
  const gMean = n ? gTotal / n : 0;
  // 主体框四条边上被判为前景的比例（框贴画面边时跳过被裁掉的那几条边）
  let rectEdgeFg = 0, rectEdgeTotal = 0;
  const touch = (x, y) => x >= 0 && x < w && y >= 0 && y < h;
  for (let x = rect.x0; x <= rect.x1; x++) {
    for (const y of [rect.y0, rect.y1]) {
      if (!touch(x, y)) continue;
      rectEdgeTotal++;
      if (mask[y * w + x]) rectEdgeFg++;
    }
  }
  for (let y = rect.y0 + 1; y < rect.y1; y++) {
    for (const x of [rect.x0, rect.x1]) {
      if (!touch(x, y)) continue;
      rectEdgeTotal++;
      if (mask[y * w + x]) rectEdgeFg++;
    }
  }
  return {
    fgRatio: fg / n,
    ringLeak: ringTotal ? ringFg / ringTotal : null,
    borderFg: borderTotal ? borderFg / borderTotal : null,
    rectEdgeFg: rectEdgeTotal ? rectEdgeFg / rectEdgeTotal : null,
    boundaryPixels: bCount,
    boundaryEdgeMean: bCount ? bEdge / bCount : 0,
    imageEdgeMean: gMean,
    boundaryEdgeRatio: bCount && gMean > 1e-6 ? (bEdge / bCount) / gMean : null,
  };
}

export default {
  AF_REGION_VERSION, AF_PAIRWISE_SIGMA,
  buildUnary, poolHalf, upsampleLabels, refineLabels,
  labelComponents, pruneComponents, holeStats, maskIoU, auditMask,
  boxCoverage, rescueThinRidges,
};

/**
 * 粗框内的前景覆盖率：`fg ∩ rect / |rect|`。
 *
 * 它与 `auditMask.fgRatio`（整幅占比）回答的问题不同：整幅占比在「模型只占画面一小块」时
 * 天然很小，不能拿来判「粗框里几乎什么都没有」。Phase 29 用它做 `subject-box-empty` 闸门：
 * 粗框合法时，框内覆盖率极低就只能说明「粗框错了」或「零件被当成背景吃掉了」。
 * 没有粗框（整幅）时返回 null，不做 0/0 伪装。
 */
export function boxCoverage(mask, w, h, rect, { fullFrame = false } = {}) {
  if (!mask || !rect || fullFrame) return null;
  const x0 = Math.max(0, Math.min(w - 1, rect.x0 | 0));
  const x1 = Math.max(0, Math.min(w - 1, rect.x1 | 0));
  const y0 = Math.max(0, Math.min(h - 1, rect.y0 | 0));
  const y1 = Math.max(0, Math.min(h - 1, rect.y1 | 0));
  let on = 0;
  let tot = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) { tot++; if (mask[y * w + x]) on++; }
  }
  return tot ? on / tot : null;
}

/**
 * 细脊救援（Phase 29 的可选后处理，只在显式策略下开启）。
 *
 * 目标：白底上的**浅色细翼/细杆**（天线、机翼、单排支撑）在 ICM 里会被成对项平滑掉——
 * 因为它们只有 1~2 px 宽，邻居绝大多数是背景标签；实测 2px 细翼的保留率为 0/0。
 * 但几何上它们是零件：像素被真实边界包住（屏障 ≥ cut）、颜色也不同于周围的背景中位色。
 *
 * 四道闸门（全部可在 report 里复核）：
 *   1) 只动**粗框内**且当前被判为背景的像素；
 *   2) 必须在**屏障 ≥ cut**（被真实边界包围）的位置；
 *   3) 颜色与**局部窗口内背景标签像素的中位色**差 ≥ margin（孔洞/阴影与背景同色，自然被排除）；
 *   4) 翻转后按连通组算**厚度 = 2·面积 / 周长**，只保留厚度 ≤ maxThickness 的细脊；
 *      成片背景/阴影块（厚度 ≫ 4）整组回退。总翻转量超 maxShare 时**整组不执行并报 capped**，
 *      绝不偷偷截断后装作完整结果。
 *
 * 不做的事：不填洞、不膨胀、不改变已有前景像素、不创造与新零件无关的大区域。
 *
 * @returns {{added:number, candidates:number, keptComponents:number, capped:boolean, reverted:number}}
 */
export function rescueThinRidges(mask, {
  lab, w, h, barrier, cut, rect, margin = 3.0, windowR = 4, minFill = 0.55,
  maxThickness = 4, maxShare = 0.15,
}) {
  const n = w * h;
  const stats = { added: 0, candidates: 0, keptComponents: 0, capped: false, reverted: 0 };
  if (!mask || !lab || !barrier || !rect) return stats;
  const rad = Math.max(1, Math.round(windowR));
  // 窗口内逐像素取样，但用**定长复用缓冲**（旧写法每候选分配 3 个数组 + 通用排序，实拍上慢 4~5 倍）
  const step = 1;
  const maxSamples = Math.min(256, (2 * rad + 1) * (2 * rad + 1));
  const bufL = new Float64Array(maxSamples);
  const bufA = new Float64Array(maxSamples);
  const bufB = new Float64Array(maxSamples);
  const pick = [];
  for (let y = Math.max(0, rect.y0); y <= Math.min(h - 1, rect.y1); y++) {
    for (let x = Math.max(0, rect.x0); x <= Math.min(w - 1, rect.x1); x++) {
      const i = y * w + x;
      if (mask[i]) continue;
      if (!Number.isFinite(barrier[i]) || barrier[i] < cut) continue;
      let tot = 0;
      let used = 0;
      for (let yy = Math.max(0, y - rad); yy <= Math.min(h - 1, y + rad); yy += step) {
        for (let xx = Math.max(0, x - rad); xx <= Math.min(w - 1, x + rad); xx += step) {
          const j = yy * w + xx;
          tot++;
          if (mask[j] || used >= maxSamples) continue;
          bufL[used] = lab[j * 3];
          bufA[used] = lab[j * 3 + 1];
          bufB[used] = lab[j * 3 + 2];
          used++;
        }
      }
      if (tot === 0 || used / tot < minFill) continue;        // 窗口里背景像素太少 → 不是薄脊
      const dl = lab[i * 3] - medianScratch(bufL, used);
      const da = lab[i * 3 + 1] - medianScratch(bufA, used);
      const db = lab[i * 3 + 2] - medianScratch(bufB, used);
      if (Math.sqrt(dl * dl + da * da + db * db) < margin) continue;   // 颜色就是背景色 → 不动
      pick.push(i);
    }
  }
  stats.candidates = pick.length;
  if (!pick.length) return stats;
  let before = 0;
  for (let i = 0; i < n; i++) if (mask[i]) before++;
  const cap = Math.max(24, Math.round(before * maxShare));
  if (pick.length > cap) { stats.capped = true; return stats; }

  const flip = new Uint8Array(n);
  for (const i of pick) flip[i] = 1;
  const seen = new Uint8Array(n);
  const queue = new Int32Array(Math.min(n, pick.length + 8));
  for (const i of pick) {
    if (seen[i]) continue;
    let qh = 0;
    let qt = 0;
    queue[qt++] = i;
    seen[i] = 1;
    const comp = [];
    while (qh < qt) {
      const c = queue[qh++];
      comp.push(c);
      const x = c % w;
      const y = (c - x) / w;
      if (x > 0 && flip[c - 1] && !seen[c - 1]) { seen[c - 1] = 1; if (qt < queue.length) queue[qt++] = c - 1; }
      if (x < w - 1 && flip[c + 1] && !seen[c + 1]) { seen[c + 1] = 1; if (qt < queue.length) queue[qt++] = c + 1; }
      if (y > 0 && flip[c - w] && !seen[c - w]) { seen[c - w] = 1; if (qt < queue.length) queue[qt++] = c - w; }
      if (y < h - 1 && flip[c + w] && !seen[c + w]) { seen[c + w] = 1; if (qt < queue.length) queue[qt++] = c + w; }
    }
    let perimeter = 0;
    let touchesFg = false;
    for (const c of comp) {
      const x = c % w;
      const y = (c - x) / w;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) { perimeter++; continue; }
      if (!flip[c - 1]) { perimeter++; if (mask[c - 1]) touchesFg = true; }
      if (!flip[c + 1]) { perimeter++; if (mask[c + 1]) touchesFg = true; }
      if (!flip[c - w]) { perimeter++; if (mask[c - w]) touchesFg = true; }
      if (!flip[c + w]) { perimeter++; if (mask[c + w]) touchesFg = true; }
    }
    const thickness = perimeter > 0 ? (2 * comp.length) / perimeter : comp.length;
    const keep = thickness <= maxThickness && (touchesFg || comp.length >= 24);
    if (keep) {
      stats.keptComponents++;
      for (const c of comp) { mask[c] = 1; stats.added++; }
    } else {
      stats.reverted += comp.length;
      for (const c of comp) flip[c] = 0;
    }
  }
  return stats;
}

/** 定长缓冲上的中位数（内部工具：原地插入排序，不分配新数组；n ≤ 64）。 */
function medianScratch(buf, n) {
  if (!n) return NaN;
  for (let k = 1; k < n; k++) {
    const v = buf[k];
    let j = k - 1;
    while (j >= 0 && buf[j] > v) { buf[j + 1] = buf[j]; j--; }
    buf[j + 1] = v;
  }
  return buf[n >> 1];
}
