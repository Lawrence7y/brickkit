/**
 * @fileoverview 区域级面内砖缝 / 色块一致率与垂直内部边界偏移诊断（纯诊断，不改 diff 门禁或打分口径）。
 *
 * 解决「外轮廓 IoU 盲区」：当外轮廓完全一致（如两端端面、机身侧面内部色块或同色砖缝），
 * `silhouetteIoU` 无法区分内部边界高低变化。本模块将重叠前景区拆成 3×3 语义子区（并支持自定义
 * `regionNorm` 子框），逐区评估内部边缘梯度匹配度、粗色类一致率与内部水平边界垂直偏移（px）。
 */

import { rgbaToLab, internalEdgeSim, labColorClass } from './metrics.js';

const GRID_NAMES_3X3 = [
  ['top-left', 'top-center', 'top-right'],
  ['mid-left', 'center', 'mid-right'],
  ['bottom-left', 'bottom-center', 'bottom-right'],
];

function regionLabel(rowIdx, colIdx, rows, cols) {
  if (rows === 3 && cols === 3) return GRID_NAMES_3X3[rowIdx][colIdx];
  return `r${rowIdx}_c${colIdx}`;
}

function normalizedXCorr(a, b, yStart, yEnd, dy) {
  const valsA = [];
  const valsB = [];
  for (let y = yStart; y <= yEnd; y++) {
    const yb = y + dy;
    if (yb < yStart || yb > yEnd) continue;
    const va = a[y];
    const vb = b[yb];
    if (va === null || vb === null) continue;
    valsA.push(va);
    valsB.push(vb);
  }
  const m = valsA.length;
  if (m < 6) return null;

  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < m; i++) {
    meanA += valsA[i];
    meanB += valsB[i];
  }
  meanA /= m;
  meanB /= m;

  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < m; i++) {
    const da = valsA[i] - meanA;
    const db = valsB[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  if (denA < 1e-6 || denB < 1e-6) return null;
  return num / Math.sqrt(denA * denB);
}

/**
 * 评估同一帧对齐后的实拍与渲染图在重叠区域内的局部色边、色块与内部边界偏移。
 *
 * @param {Uint8Array} photoRgba
 * @param {Uint8Array} photoMask
 * @param {Uint8Array} renderRgba
 * @param {Uint8Array} renderMask
 * @param {number} W
 * @param {number} H
 * @param {{ rows?: number, cols?: number, regionNorm?: number[]|null, maxShiftPx?: number }} [opts]
 * @returns {object}
 */
export function analyzeRegionalInternalFit(photoRgba, photoMask, renderRgba, renderMask, W, H, opts = {}) {
  const rows = Number.isInteger(opts.rows) && opts.rows >= 1 ? opts.rows : 3;
  const cols = Number.isInteger(opts.cols) && opts.cols >= 1 ? opts.cols : 3;
  const maxShiftPx = Number.isInteger(opts.maxShiftPx) && opts.maxShiftPx >= 1 ? opts.maxShiftPx : 16;
  const regionNorm = Array.isArray(opts.regionNorm) && opts.regionNorm.length === 4 ? opts.regionNorm : null;

  if (!photoRgba || !photoMask || !renderRgba || !renderMask || W < 8 || H < 8) {
    return { ok: false, reason: 'invalid-input', regions: [], worstRegions: [] };
  }

  const n = W * H;
  const inter = new Uint8Array(n);
  let interCount = 0;
  let bx0 = W;
  let by0 = H;
  let bx1 = -1;
  let by1 = -1;

  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const i = row + x;
      if (photoMask[i] && renderMask[i]) {
        inter[i] = 1;
        interCount++;
        if (x < bx0) bx0 = x;
        if (x > bx1) bx1 = x;
        if (y < by0) by0 = y;
        if (y > by1) by1 = y;
      }
    }
  }

  if (interCount < 64 || bx1 <= bx0 || by1 <= by0) {
    return { ok: false, reason: 'insufficient-overlap', regions: [], worstRegions: [] };
  }

  // 严格内部掩膜：剔除上下各 2px / 左右各 1px 的外轮廓，保证只量面内色边/砖缝
  const interInner = new Uint8Array(n);
  for (let y = Math.max(2, by0); y <= Math.min(H - 3, by1); y++) {
    const row = y * W;
    for (let x = Math.max(1, bx0); x <= Math.min(W - 2, bx1); x++) {
      const i = row + x;
      if (!inter[i]) continue;
      if (
        inter[i - 1] && inter[i + 1]
        && inter[i - W] && inter[i + W]
        && inter[i - 2 * W] && inter[i + 2 * W]
      ) {
        interInner[i] = 1;
      }
    }
  }

  const labA = rgbaToLab(photoRgba, n);
  const labB = rgbaToLab(renderRgba, n);

  const vGrad = (rgba, i) => {
    const up = (i - W) * 4;
    const dn = (i + W) * 4;
    const dr = rgba[dn] - rgba[up];
    const dg = rgba[dn + 1] - rgba[up + 1];
    const db = rgba[dn + 2] - rgba[up + 2];
    return Math.sqrt((dr * dr + dg * dg + db * db) / 3);
  };

  const evaluateSubBox = (rx0, ry0, rx1, ry1, name) => {
    const x0 = Math.max(0, Math.min(W - 1, Math.floor(rx0)));
    const y0 = Math.max(0, Math.min(H - 1, Math.floor(ry0)));
    const x1 = Math.max(x0, Math.min(W - 1, Math.floor(rx1)));
    const y1 = Math.max(y0, Math.min(H - 1, Math.floor(ry1)));

    const subMa = new Uint8Array(n);
    const subMb = new Uint8Array(n);
    let overlapCount = 0;
    let sameClassCount = 0;

    for (let y = y0; y <= y1; y++) {
      const row = y * W;
      for (let x = x0; x <= x1; x++) {
        const i = row + x;
        if (photoMask[i]) subMa[i] = 1;
        if (renderMask[i]) subMb[i] = 1;
        if (inter[i]) {
          overlapCount++;
          const cA = labColorClass(labA[i * 3], labA[i * 3 + 1], labA[i * 3 + 2]);
          const cB = labColorClass(labB[i * 3], labB[i * 3 + 1], labB[i * 3 + 2]);
          if (cA === cB) sameClassCount++;
        }
      }
    }

    if (overlapCount < 32) {
      return {
        name,
        bbox: { x0, y0, x1, y1 },
        overlapPixels: overlapCount,
        active: false,
        internalEdgeSim: null,
        colorAgreement: null,
        estimatedShiftY: null,
        seamProfileCorr: null,
        bestShiftCorr: null,
        regionHealth: null,
        diagnosis: null,
      };
    }

    const edgeRes = internalEdgeSim(photoRgba, renderRgba, subMa, subMb, W, H, { grid: 4, inset: 1 });
    const colorAgreement = +(sameClassCount / overlapCount).toFixed(4);

    const rowEnergyA = new Array(H).fill(null);
    const rowEnergyB = new Array(H).fill(null);
    let peakA = 0;
    let peakB = 0;

    for (let y = y0; y <= y1; y++) {
      const row = y * W;
      let sumA = 0;
      let sumB = 0;
      let cnt = 0;
      for (let x = x0; x <= x1; x++) {
        const i = row + x;
        if (!interInner[i]) continue;
        sumA += vGrad(photoRgba, i);
        sumB += vGrad(renderRgba, i);
        cnt++;
      }
      if (cnt >= 3) {
        const ea = sumA / cnt;
        const eb = sumB / cnt;
        rowEnergyA[y] = ea;
        rowEnergyB[y] = eb;
        if (ea > peakA) peakA = ea;
        if (eb > peakB) peakB = eb;
      }
    }

    const corrAt0 = normalizedXCorr(rowEnergyA, rowEnergyB, y0, y1, 0);
    let bestDy = null;
    let bestCorr = -Infinity;
    const minPeak = Math.min(peakA, peakB);
    if (minPeak > 8) {
      for (let dy = -maxShiftPx; dy <= maxShiftPx; dy++) {
        const c = normalizedXCorr(rowEnergyA, rowEnergyB, y0, y1, dy);
        if (c !== null && (c > bestCorr || (Math.abs(c - bestCorr) < 1e-6 && Math.abs(dy) < Math.abs(bestDy ?? Infinity)))) {
          bestCorr = c;
          bestDy = dy;
        }
      }
    }

    const validShift = bestDy !== null && bestCorr >= 0.25;
    const estimatedShiftY = validShift ? bestDy : null;
    const edgeScore = edgeRes.internalEdgeSim;
    const baseHealth = 0.6 * (edgeScore ?? colorAgreement) + 0.4 * colorAgreement;
    const shiftPenalty = estimatedShiftY !== null ? Math.min(0.35, Math.abs(estimatedShiftY) * 0.02) : 0;
    const regionHealth = +Math.max(0, Math.min(1, baseHealth - shiftPenalty)).toFixed(4);

    let diagnosis = '面内色块与砖缝特征基本对齐';
    if (estimatedShiftY !== null && Math.abs(estimatedShiftY) >= 2) {
      const dir = estimatedShiftY > 0 ? '下移' : '上移';
      diagnosis = `内部色边/端面上沿相对实拍${dir}约 ${Math.abs(estimatedShiftY)}px（signed=${estimatedShiftY > 0 ? '+' : ''}${estimatedShiftY}px）`;
    } else if (colorAgreement < 0.5) {
      diagnosis = `区域颜色一致率偏低（${(colorAgreement * 100).toFixed(1)}%），可能存在错色块或错高分色`;
    } else if (edgeScore !== null && edgeScore < 0.45) {
      diagnosis = `区域内部砖缝密度分布差异较大（internalEdgeSim=${edgeScore.toFixed(3)}）`;
    }

    return {
      name,
      bbox: { x0, y0, x1, y1 },
      overlapPixels: overlapCount,
      active: true,
      internalEdgeSim: edgeScore !== null ? +edgeScore.toFixed(4) : null,
      edgeDensityA: edgeRes.edgeDensityA !== null ? +edgeRes.edgeDensityA.toFixed(4) : null,
      edgeDensityB: edgeRes.edgeDensityB !== null ? +edgeRes.edgeDensityB.toFixed(4) : null,
      colorAgreement,
      estimatedShiftY,
      seamProfileCorr: corrAt0 !== null ? +corrAt0.toFixed(4) : null,
      bestShiftCorr: validShift ? +bestCorr.toFixed(4) : null,
      regionHealth,
      diagnosis,
    };
  };

  const bw = bx1 - bx0 + 1;
  const bh = by1 - by0 + 1;
  const regions = [];
  for (let r = 0; r < rows; r++) {
    const ry0 = by0 + Math.floor((r * bh) / rows);
    const ry1 = by0 + Math.floor(((r + 1) * bh) / rows) - 1;
    for (let c = 0; c < cols; c++) {
      const rx0 = bx0 + Math.floor((c * bw) / cols);
      const rx1 = bx0 + Math.floor(((c + 1) * bw) / cols) - 1;
      regions.push(evaluateSubBox(rx0, ry0, Math.max(rx0, rx1), Math.max(ry0, ry1), regionLabel(r, c, rows, cols)));
    }
  }

  let customRegion = null;
  if (regionNorm) {
    const [nx, ny, nw, nh] = regionNorm.map(Number);
    if ([nx, ny, nw, nh].every(Number.isFinite) && nw > 0 && nh > 0) {
      const cx0 = bx0 + nx * bw;
      const cy0 = by0 + ny * bh;
      const cx1 = cx0 + nw * bw - 1;
      const cy1 = cy0 + nh * bh - 1;
      customRegion = evaluateSubBox(cx0, cy0, Math.max(cx0, cx1), Math.max(cy0, cy1), 'custom');
    }
  }

  const globalSummary = evaluateSubBox(bx0, by0, bx1, by1, 'overall');
  const activeRegions = regions.filter((r) => r.active && r.regionHealth !== null);
  const worstRegions = activeRegions
    .slice()
    .sort((a, b) => a.regionHealth - b.regionHealth)
    .slice(0, 3);

  return {
    ok: true,
    overlapBBox: { x0: bx0, y0: by0, x1: bx1, y1: by1 },
    overallInternalEdgeSim: globalSummary.internalEdgeSim,
    overallColorAgreement: globalSummary.colorAgreement,
    overallEstimatedShiftY: globalSummary.estimatedShiftY,
    worstRegions,
    regions,
    ...(customRegion ? { customRegion } : {}),
  };
}
