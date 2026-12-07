/**
 * @fileoverview 三向包围盒反解、微扰机位标定与逐层轮廓切片分类。
 */

import fs from 'node:fs';
import path from 'node:path';
import { partBoxes } from '../core.js';
import { scoreCpuProjection } from '../cpu-raster.js';
import { rgbaToLab, extractPhotoMaskCached, scorePair, colorClass, labColorClass, COLOR_CLASS_NAMES, rotatePrepared } from '../diff.js';
import { angDist } from './subject.js';

// ------------------------------------------------------------------ 1) 三向 3D 包围盒比例反解
/**
 * 统计模型的真实三向物理跨度
 */
export function computeModelSpan(model, catalog) {
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;

  for (const p of model.parts || []) {
    const def = catalog.parts?.[p.part];
    if (!def) continue;
    for (const b of partBoxes(p, def)) {
      minX = Math.min(minX, b.x0);
      maxX = Math.max(maxX, b.x1);
      minY = Math.min(minY, b.y0);
      maxY = Math.max(maxY, b.y1);
      minZ = Math.min(minZ, b.z0);
      maxZ = Math.max(maxZ, b.z1);
    }
  }

  if (!Number.isFinite(minX)) {
    minX = maxX = minY = maxY = minZ = maxZ = 0;
  }

  const xStuds = +(maxX - minX).toFixed(2);
  const zStuds = +(maxZ - minZ).toFixed(2);
  const yPlates = +(maxY - minY).toFixed(1);
  const yStuds = +(yPlates * 0.4).toFixed(2); // 1 plate = 0.4 stud

  const xMm = +(xStuds * 8).toFixed(1);
  const zMm = +(zStuds * 8).toFixed(1);
  const yMm = +(yPlates * 3.2).toFixed(1);

  return {
    minX,
    maxX,
    minY,
    maxY,
    minZ,
    maxZ,
    xStuds,
    zStuds,
    yPlates,
    yStuds,
    xMm,
    zMm,
    yMm,
    aspect: {
      xy: yStuds > 0 ? +(xStuds / yStuds).toFixed(3) : 0,
      zy: yStuds > 0 ? +(zStuds / yStuds).toFixed(3) : 0,
      xz: zStuds > 0 ? +(xStuds / zStuds).toFixed(3) : 0,
    },
  };
}

function autocorrelationPitch1D(signal, lagMin, lagMax) {
  const N = signal.length;
  if (N < lagMin * 2 + 2 || lagMax <= lagMin) return null;
  let sum = 0;
  for (let i = 0; i < N; i++) sum += signal[i];
  const mean = sum / N;
  const s = new Float64Array(N);
  let totalSq = 0;
  for (let i = 0; i < N; i++) {
    s[i] = signal[i] - mean;
    totalSq += s[i] * s[i];
  }
  if (totalSq / N < 1e-6) return null;

  const hi = Math.min(lagMax, Math.floor(N / 2));
  if (hi <= lagMin + 1) return null;
  const R = new Float64Array(hi + 1);
  let maxR = -1;
  for (let lag = lagMin; lag <= hi; lag++) {
    let num = 0, e0 = 0, e1 = 0;
    const limit = N - lag;
    for (let i = 0; i < limit; i++) {
      const a = s[i], b = s[i + lag];
      num += a * b;
      e0 += a * a;
      e1 += b * b;
    }
    const r = (e0 > 1e-9 && e1 > 1e-9) ? num / Math.sqrt(e0 * e1) : 0;
    R[lag] = r;
    if (lag > lagMin && lag < hi && r > maxR) maxR = r;
  }
  if (maxR <= 0.25) return null;

  for (let lag = lagMin + 1; lag < hi; lag++) {
    const r = R[lag];
    if (!(r >= R[lag - 1] && r >= R[lag + 1] && (r > R[lag - 1] || r > R[lag + 1]))) continue;
    if (r <= 0.25 || r < maxR * 0.65) continue;
    const win = Math.max(2, Math.floor(lag * 0.45));
    let leftMin = Infinity, rightMin = Infinity;
    for (let k = Math.max(lagMin, lag - win); k < lag; k++) if (R[k] < leftMin) leftMin = R[k];
    for (let k = lag + 1; k <= Math.min(hi, lag + win); k++) if (R[k] < rightMin) rightMin = R[k];
    const trough = Math.max(leftMin, rightMin);
    const ratio = trough <= 0 ? Infinity : r / trough;
    // 显著性门槛：原为 1.15（要求峰明显高于两侧谷）。实测在低对比度/强低频趋势的真实掩膜上，
    // 真实凸点周期（底视 lag=16/17）的 ratio 只有 1.02，被 1.15 一刀切掉 → no-pitch → 尺度静默回退。
    // 因此放宽到 1.02，并用「relaxedProminence」标记这类临界峰，交由调用方决定是否再采信。
    if (ratio >= 1.02) {
      return {
        pitchPx: lag,
        confidence: +r.toFixed(3),
        prominenceRatio: Number.isFinite(ratio) ? +ratio.toFixed(3) : 999,
        ...(ratio < 1.15 ? { relaxedProminence: true } : {}),
      };
    }
  }
  return null;
}

/**
 * 一维信号高通（减移动平均）：去掉缓慢的亮度/掩膜趋势，只留周期成分。
 *
 * 为什么需要：真实底视掩膜的投影信号里，低频趋势让自相关整体缓慢衰减，
 * 峰谷比被压到 ~1.02（实测），凸点周期因此被判为"无周期性"。
 * 减去宽度为信号长度 1/4 的移动平均后，底视 z 向在 lag=16/17 处恢复到可辨识的局部极大。
 */
function highpassSignal(signal, windowFrac = 0.25) {
  const N = signal.length;
  const w = Math.max(3, Math.round(N * windowFrac));
  const out = new Float64Array(N);
  let acc = 0;
  for (let i = 0; i < N; i++) {
    acc += signal[i];
    if (i >= w) acc -= signal[i - w];
    const n = Math.min(i + 1, w);
    out[i] = signal[i] - acc / n;
  }
  return out;
}

/**
 * 基于仰视/俯视正交掩膜的一维自相关 Stud Pitch 估计（供 dimsBase: 'xz' 使用）。
 * 同时支持二值掩膜边缘/孔洞投影与 RGBA 前景内明度周期纹理。
 */
export function estimateStudPitch(maskInfo, opts = {}) {
  if (!maskInfo || !maskInfo.mask || !maskInfo.w || !maskInfo.h) {
    return { ok: false, reason: 'no-mask', pitchPx: null };
  }
  if (maskInfo.degraded) {
    return { ok: false, reason: 'degraded-mask', pitchPx: null };
  }
  const { mask, w, h, rgba } = maskInfo;
  let minX = w, maxX = -1, minY = h, maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (mask[row + x]) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return { ok: false, reason: 'empty-mask', pitchPx: null };
  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  if (bw < 16 || bh < 16) return { ok: false, reason: 'bbox-too-small', pitchPx: null, bw, bh };

  const lagMin = Math.max(4, opts.minPitchPx ?? Math.floor(Math.min(bw, bh) / 48));
  const lagMax = Math.min(Math.floor(Math.max(bw, bh) / 2), opts.maxPitchPx ?? Math.floor(Math.min(bw, bh) / 2));

  const maskCol = new Float64Array(bw);
  const maskRow = new Float64Array(bh);
  const lumColSum = rgba ? new Float64Array(bw) : null;
  const lumRowSum = rgba ? new Float64Array(bh) : null;
  for (let dy = 0; dy < bh; dy++) {
    const y = minY + dy;
    const row = y * w;
    for (let dx = 0; dx < bw; dx++) {
      const i = row + minX + dx;
      if (!mask[i]) continue;
      maskCol[dx] += 1;
      maskRow[dy] += 1;
      if (rgba) {
        const o = i * 4;
        const lum = 0.2126 * rgba[o] + 0.7152 * rgba[o + 1] + 0.0722 * rgba[o + 2];
        lumColSum[dx] += lum;
        lumRowSum[dy] += lum;
      }
    }
  }

  const meanCol = rgba ? new Float64Array(bw) : null;
  const meanRow = rgba ? new Float64Array(bh) : null;
  if (rgba) {
    for (let dx = 0; dx < bw; dx++) meanCol[dx] = maskCol[dx] > 0 ? lumColSum[dx] / maskCol[dx] : 0;
    for (let dy = 0; dy < bh; dy++) meanRow[dy] = maskRow[dy] > 0 ? lumRowSum[dy] / maskRow[dy] : 0;
  }

  const cands = [];
  const trySig = (sig, axis, source) => {
    const hit = autocorrelationPitch1D(sig, lagMin, Math.min(lagMax, Math.floor(sig.length / 2)));
    if (hit) cands.push({ ...hit, axis, source });
  };
  trySig(maskCol, 'x', 'mask');
  trySig(maskRow, 'z', 'mask');
  if (rgba) {
    trySig(meanCol, 'x', 'rgba');
    trySig(meanRow, 'z', 'rgba');
    // 高通后再试一遍：真实照片的低频趋势会把峰谷比压到 ~1.02，原口径因此判成 no-pitch
    // （实测黄灰飞船底视：高通后 z 向在 lag=16/17 处恢复可辨识局部极大）。
    const hpCol = highpassSignal(meanCol);
    const hpRow = highpassSignal(meanRow);
    trySig(hpCol, 'x', 'rgba-highpass');
    trySig(hpRow, 'z', 'rgba-highpass');
  }
  if (!cands.length) return { ok: false, reason: 'no-pitch', pitchPx: null, bw, bh };

  cands.sort((a, b) => b.confidence - a.confidence);
  const byAxis = (axis) => cands.find((c) => c.axis === axis) || null;
  const xPeak = byAxis('x');
  const zPeak = byAxis('z');
  const best = cands[0];
  const independentAxes = Number(Boolean(xPeak)) + Number(Boolean(zPeak));
  let pX = xPeak?.pitchPx ?? best.pitchPx;
  let pZ = zPeak?.pitchPx ?? best.pitchPx;
  // A 2× relationship between the two image axes is a harmonic, not a physical
  // rectangular base. Use the longer period for both axes and expose the decision.
  // This prevents a half-period brick seam from becoming a false absolute anchor.
  let harmonicWarning = null;
  if (xPeak && zPeak) {
    const ratio = Math.max(pX, pZ) / Math.max(1e-6, Math.min(pX, pZ));
    if (Math.abs(ratio - 2) <= 0.25) {
      const harmonic = Math.max(pX, pZ);
      pX = harmonic;
      pZ = harmonic;
      harmonicWarning = `两轴周期呈 ${ratio.toFixed(2)}× 关系，疑似谐波；已采用较长周期`;
    }
  }
  const pitchPx = (pX + pZ) / 2;
  const axisSource = {
    x: xPeak ? 'own-peak' : 'isotropic-fallback',
    z: zPeak ? 'own-peak' : 'isotropic-fallback',
  };
  const xStuds = Math.max(2, Math.min(96, Math.round(bw / pX)));
  const zStuds = Math.max(2, Math.min(96, Math.round(bh / pZ)));
  const bboxAspect = bw / bh;
  const studAspect = xStuds / zStuds;
  if (Math.abs(bboxAspect - studAspect) / Math.max(1e-6, bboxAspect) > 0.20) {
    return { ok: false, reason: 'aspect-mismatch', pitchPx: +pitchPx.toFixed(3), bw, bh, axisSource };
  }
  const reliable = independentAxes === 2
    && Number(best.confidence) >= 0.30
    && !harmonicWarning
    && !best.relaxedProminence;
  return {
    ok: true,
    reliable,
    pitchPx: +pitchPx.toFixed(3),
    pitchXPx: +pX.toFixed(3),
    pitchZPx: +pZ.toFixed(3),
    xStuds,
    zStuds,
    confidence: best.confidence,
    source: best.source,
    axisSource,
    ...(independentAxes < 2 ? { reliabilityReason: 'single-axis-period' } : {}),
    ...(best.relaxedProminence ? { relaxedProminence: true } : {}),
    ...(harmonicWarning ? { harmonicWarning } : {}),
    bw,
    bh,
  };
}

/**
 * 根据实拍照片长宽比反解目标格数
 */
export function solveDimensions(modelSpan, photoAspects, opts = {}) {
  const rawBase = opts.dimsBase ?? opts.base ?? 'yPlates';
  // 'auto'：优先用「正交图凸点周期」定绝对尺度（xz 路径），拿不到可靠周期再回退 yPlates。
  // 纯照片默认入口用它——否则整机尺度会挂在一个与实物无关的基准高度上（实测把 15.7 格解成 22 格）。
  const wantsAuto = rawBase === 'auto';
  let base = wantsAuto ? 'xz' : (rawBase === 'bottom_xz' ? 'xz' : rawBase);
  const targetXY = photoAspects.targetXY ?? null;
  const targetZY = photoAspects.targetZY ?? null;
  const targetXZ = photoAspects.targetXZ ?? null;

  let targetXStuds = modelSpan.xStuds;
  let targetZStuds = modelSpan.zStuds;
  let targetYPlates = modelSpan.yPlates;
  let baseFallback = null;
  let studPitchEstimate = null;

  if (base === 'xz') {
    const hasExplicit = opts.baseWidth != null || opts.baseDepth != null;
    const orthoMask = opts.orthoMask ?? opts.bottomMask ?? opts.topMask ?? null;
    if (hasExplicit) {
      targetXStuds = opts.baseWidth != null
        ? +Number(opts.baseWidth).toFixed(2)
        : (targetXZ != null && targetXZ > 0 && opts.baseDepth != null
          ? +(Number(opts.baseDepth) * targetXZ).toFixed(2)
          : modelSpan.xStuds);
      targetZStuds = opts.baseDepth != null
        ? +Number(opts.baseDepth).toFixed(2)
        : (targetXZ != null && targetXZ > 0 ? +(targetXStuds / targetXZ).toFixed(2) : modelSpan.zStuds);
      if (targetXY != null && targetXY > 0) {
        targetYPlates = +((targetXStuds / targetXY) * 2.5).toFixed(1);
      } else if (targetZY != null && targetZY > 0) {
        targetYPlates = +((targetZStuds / targetZY) * 2.5).toFixed(1);
      }
    } else if (orthoMask) {
      if (orthoMask.degraded) {
        base = 'yPlates';
        baseFallback = 'degraded-ortho-mask';
      } else {
        studPitchEstimate = estimateStudPitch(orthoMask, opts);
        if (studPitchEstimate.ok) {
          targetXStuds = studPitchEstimate.xStuds;
          targetZStuds = studPitchEstimate.zStuds;
          // auto 的额外门槛：凸点解出的格数必须与「照片长宽比」自洽，且落在合理范围。
          // 否则宁可回退到 yPlates 并写明原因——绝不让一个坏尺度静默进入装配。
          if (wantsAuto) {
            const pitchOk = studPitchEstimate.reliable !== false
              && studPitchEstimate.confidence >= 0.30;
            const inRange = targetXStuds >= 3 && targetXStuds <= 96 && targetZStuds >= 3 && targetZStuds <= 96;
            const xzConsistent = targetXZ == null || targetXZ <= 0
              || Math.abs((targetXStuds / targetZStuds) / targetXZ - 1) <= 0.25;
            if (!pitchOk) { base = 'yPlates'; baseFallback = 'low-confidence-pitch'; }
            else if (!inRange) { base = 'yPlates'; baseFallback = 'implausible-stud-count'; }
            else if (!xzConsistent) { base = 'yPlates'; baseFallback = 'pitch-aspect-conflict'; }
          }
          if (base === 'xz') {
            if (targetXY != null && targetXY > 0) {
              targetYPlates = +((targetXStuds / targetXY) * 2.5).toFixed(1);
            } else if (targetZY != null && targetZY > 0) {
              targetYPlates = +((targetZStuds / targetZY) * 2.5).toFixed(1);
            }
          }
        } else {
          base = 'yPlates';
          baseFallback = 'no-pitch';
        }
      }
    } else if (targetXZ != null && targetXZ > 0 && !wantsAuto) {
      // 只有**显式** dimsBase:'xz' 才允许用「基准宽度 + 照片长宽比」这条弱路径。
      // auto 模式下它会把 X 钉在基准值（如 8 格）上，等于换了个名目的假设尺度，
      // 因此 auto 宁可回退 yPlates 并写明 no-xz-anchor。
      targetXStuds = modelSpan.xStuds;
      targetZStuds = +(targetXStuds / targetXZ).toFixed(2);
      if (targetXY != null && targetXY > 0) {
        targetYPlates = +((targetXStuds / targetXY) * 2.5).toFixed(1);
      } else if (targetZY != null && targetZY > 0) {
        targetYPlates = +((targetZStuds / targetZY) * 2.5).toFixed(1);
      }
    } else {
      base = 'yPlates';
      baseFallback = 'no-xz-anchor';
    }
  }

  if (base === 'yPlates') {
    const yStuds = modelSpan.yStuds;
    if (targetXY != null && yStuds > 0) {
      targetXStuds = +(yStuds * targetXY).toFixed(2);
    }
    if (targetZY != null && yStuds > 0) {
      targetZStuds = +(yStuds * targetZY).toFixed(2);
    } else if (targetXZ != null && targetXStuds > 0) {
      targetZStuds = +(targetXStuds / targetXZ).toFixed(2);
    }
  } else if (base !== 'xz') {
    // 以 xStuds 为基准
    const xStuds = modelSpan.xStuds;
    targetXStuds = xStuds;
    if (targetXY != null && targetXY > 0) {
      const yStuds = xStuds / targetXY;
      targetYPlates = +(yStuds * 2.5).toFixed(1);
      if (targetZY != null) {
        targetZStuds = +(yStuds * targetZY).toFixed(2);
      } else if (targetXZ != null) {
        targetZStuds = +(xStuds / targetXZ).toFixed(2);
      }
    } else if (targetXZ != null && targetXZ > 0) {
      targetZStuds = +(xStuds / targetXZ).toFixed(2);
    }
  }

  const deltaXStuds = +(targetXStuds - modelSpan.xStuds).toFixed(2);
  const deltaZStuds = +(targetZStuds - modelSpan.zStuds).toFixed(2);
  const deltaYPlates = +(targetYPlates - modelSpan.yPlates).toFixed(1);

  return {
    modelSpan,
    aspectRatios: {
      model: modelSpan.aspect,
      target: {
        xy: targetXY,
        zy: targetZY,
        xz: targetXZ,
      },
      sources: photoAspects.sources || {},
    },
    ...(studPitchEstimate ? { studPitchEstimate } : {}),
    targets: {
      base,
      ...(rawBase !== base ? { baseRequested: rawBase } : {}),
      ...(baseFallback ? { baseFallback } : {}),
      targetXStuds,
      targetZStuds,
      targetYPlates,
      deltaXStuds,
      deltaZStuds,
      deltaYPlates,
      targetXMm: +(targetXStuds * 8).toFixed(1),
      targetZMm: +(targetZStuds * 8).toFixed(1),
      targetYMm: +(targetYPlates * 3.2).toFixed(1),
    },
  };
}

// ------------------------------------------------------------------ 2) 机位偏差自动标定诊断
/**
 * 对照片进行微扰角度标定
 */
export async function calibratePoses(session, model, catalog, photos, photoDir, opts = {}) {
  const results = [];
  const sweepAzRange = opts.sweepAzRange || [-15, 0, 15];
  const sweepElRange = opts.sweepElRange || [0];
  const cpuPrefilter = opts.cpuPrefilter !== false && sweepAzRange.length > 3;

  for (const p of photos) {
    if (p.kind !== 'exterior' && p.kind !== 'top' && p.kind !== 'manual') continue;
    if (p.state && p.state !== 'closed') continue;

    const fullPath = path.isAbsolute(p.file) ? p.file : path.join(photoDir, p.file);
    if (!fs.existsSync(fullPath)) continue;

    const fileBuf = fs.readFileSync(fullPath);
    const declaredAz = p.azimuth ?? 0;
    const declaredEl = p.elevation ?? (p.kind === 'top' ? 88 : 0);
    const whiteRescue = Boolean(p.whiteRescue ?? opts.whiteRescue);
    const symmetricRescue = Boolean(p.symmetricRescue ?? opts.symmetricRescue ?? whiteRescue);

    let declaredScore = null;
    let bestScoreVal = -Infinity;
    let bestAz = declaredAz;
    let bestEl = declaredEl;

    let candidatePairs = [];
    for (const dAz of sweepAzRange) {
      for (const dEl of sweepElRange) {
        candidatePairs.push({ dAz, dEl });
      }
    }

    if (cpuPrefilter && catalog) {
      try {
        let maskInfo = await extractPhotoMaskCached(fileBuf, {
          subject: p.subject,
          foregroundMask: p.foregroundMask ?? null,
          dir: photoDir,
          height: 160,
          elevation: declaredEl,
          whiteRescue,
          symmetricRescue,
        });
        if (p.roll) maskInfo = rotatePrepared(maskInfo, p.roll);

        const scored = candidatePairs.map((c) => {
          const candAz = (declaredAz + c.dAz + 360) % 360;
          const candEl = Math.max(-90, Math.min(90, declaredEl + c.dEl));
          const cpu = scoreCpuProjection(maskInfo, model, catalog, {
            az: candAz,
            el: candEl,
            roll: 0,
            w: 160,
            h: 160,
          });
          return { ...c, score: cpu.silhouetteIoU ?? cpu.fastScore ?? 0 };
        });

        scored.sort((a, b) => b.score - a.score);
        const top = scored.filter((s) => !(s.dAz === 0 && s.dEl === 0)).slice(0, 3);
        candidatePairs = [{ dAz: 0, dEl: 0 }, ...top];
      } catch {
        // Fallback to full pairs
      }
    }

    for (const { dAz, dEl } of candidatePairs) {
      const candAz = (declaredAz + dAz + 360) % 360;
      const candEl = Math.max(-90, Math.min(90, declaredEl + dEl));
      const shotBuf = await session.shot({ az: candAz, el: candEl, w: 320, h: 320, ortho: true });
      const score = await scorePair(fileBuf, shotBuf, {
        height: 320,
        kind: p.kind,
        subject: p.subject ?? null,
        foregroundMask: p.foregroundMask ?? null,
        dir: photoDir,
        roll: p.roll ?? 0,
        fast: true,
        elevation: declaredEl,
        whiteRescue,
        symmetricRescue,
      });

      if (dAz === 0 && dEl === 0) {
        declaredScore = score;
      }
      if (score.jointScore > bestScoreVal) {
        bestScoreVal = score.jointScore;
        bestAz = candAz;
        bestEl = candEl;
      }
    }

    const decScoreVal = declaredScore ? declaredScore.jointScore : bestScoreVal;
    const scoreGain = +(bestScoreVal - decScoreVal).toFixed(3);
    const azDiff = angDist(bestAz, declaredAz);
    const needsCorrection = azDiff >= 15 && scoreGain >= 0.03;

    results.push({
      photoId: p.id,
      file: p.file,
      declared: { azimuth: declaredAz, elevation: declaredEl },
      calibrated: { azimuth: bestAz, elevation: bestEl },
      declaredScore: +decScoreVal.toFixed(3),
      bestScore: +bestScoreVal.toFixed(3),
      scoreGain,
      azDiff,
      needsCorrection,
      suggestion: needsCorrection
        ? `建议将照片 ${p.id} 机位修正为 az=${bestAz}°, el=${bestEl}°（得分提升 +${scoreGain}）`
        : null,
    });
  }

  return results;
}

// ------------------------------------------------------------------ 3) 逐层宽度剖面与颜色差异
/** 取单行掩膜的全部前景连通段宽度（像素），供 computeLayerProfile 记录剪影轮廓。
 *  只存宽度（而不是 {x0,x1,w} 对象）是为了控制 diagnose JSON 体积：分类器只需要「这一行有多少条
 *  独立竖柱、各自多宽」，左右边界已由 xLeft/xRight 单独给出。 */
function rowRunsOf(mask, w, y) {
  const runs = [];
  let s = -1;
  for (let x = 0; x <= w; x++) {
    const on = x < w && mask[y * w + x];
    if (on && s < 0) s = x;
    if (!on && s >= 0) {
      runs.push(x - s);
      s = -1;
    }
  }
  return runs;
}

function medianOf(list) {
  const a = [...list].filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return NaN;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** 过滤与主前景不连通的小块背景噪点（例如平视图上方桌面杂物/模糊键盘碎屑）。 */
export function filterMainForegroundMask(mask, w, h, { minComponentRatio = 0.025 } = {}) {
  if (!mask || !w || !h) return mask;
  const n = w * h;
  const labels = new Int32Array(n);
  const queue = new Int32Array(n);
  const sizes = [0];
  let compCount = 0;
  let totalFg = 0;
  for (let i = 0; i < n; i++) {
    if (!mask[i] || labels[i]) continue;
    compCount++;
    const cid = compCount;
    let qh = 0, qt = 0;
    queue[qt++] = i;
    labels[i] = cid;
    while (qh < qt) {
      const idx = queue[qh++];
      const x = idx % w;
      if (x > 0 && mask[idx - 1] && !labels[idx - 1]) { labels[idx - 1] = cid; queue[qt++] = idx - 1; }
      if (x + 1 < w && mask[idx + 1] && !labels[idx + 1]) { labels[idx + 1] = cid; queue[qt++] = idx + 1; }
      if (idx >= w && mask[idx - w] && !labels[idx - w]) { labels[idx - w] = cid; queue[qt++] = idx - w; }
      if (idx + w < n && mask[idx + w] && !labels[idx + w]) { labels[idx + w] = cid; queue[qt++] = idx + w; }
    }
    sizes[cid] = qt;
    totalFg += qt;
  }
  if (compCount <= 1 || totalFg === 0) return mask;
  let maxCnt = 0;
  for (let cid = 1; cid <= compCount; cid++) {
    if (sizes[cid] > maxCnt) maxCnt = sizes[cid];
  }
  const thresh = totalFg * minComponentRatio;
  const keep = new Uint8Array(compCount + 1);
  let keptAll = true;
  for (let cid = 1; cid <= compCount; cid++) {
    if (sizes[cid] === maxCnt || sizes[cid] >= thresh) keep[cid] = 1;
    else keptAll = false;
  }
  if (keptAll) return mask;
  const cleaned = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (labels[i] && keep[labels[i]]) cleaned[i] = 1;
  }
  return cleaned;
}

/**
 * 计算逐层几何宽度剖面与颜色分布差异
 */
export function computeLayerProfile(model, catalog, renderMaskInfo, photoMaskInfo, opts = {}) {
  const bands = opts.bands || 5;
  const modelSpan = opts.modelSpan || computeModelSpan(model, catalog);
  const totalPlates = modelSpan.maxY - modelSpan.minY;

  // 1. 提取渲染掩膜在每行的跨度
  let rTop = Infinity, rBot = -Infinity;
  const rRowWidths = [];
  if (renderMaskInfo) {
    const { mask, w, h } = renderMaskInfo;
    for (let y = 0; y < h; y++) {
      let l = Infinity, r = -1;
      for (let x = 0; x < w; x++) {
        if (mask[y * w + x]) {
          if (x < l) l = x;
          if (x > r) r = x;
        }
      }
      if (l <= r) {
        // xLeft/xRight 是给 P10「层带截面形状识别」用的剪影左右边界（像素坐标，与 w 同口径）；
        // 既有消费方只读 { y, w }，新增这两个键不改变任何既有字段的值。
        // runs 记录该行内所有前景连通段（px），用于识别「空腔中的独立细柱/芯柱」（圆砖判别）。
        rRowWidths.push({ y, xLeft: l, xRight: r, w: r - l + 1, runs: rowRunsOf(mask, w, y) });
        rTop = Math.min(rTop, y);
        rBot = Math.max(rBot, y);
      }
    }
  }

  // 2. 提取实拍照片掩膜在每行的跨度（先过滤 <2.5% 的孤立背景噪点）
  let pTop = Infinity, pBot = -Infinity;
  const pRowWidths = [];
  const cleanPhotoMask = photoMaskInfo ? filterMainForegroundMask(photoMaskInfo.mask, photoMaskInfo.w, photoMaskInfo.h) : null;
  if (photoMaskInfo && cleanPhotoMask) {
    const { w, h } = photoMaskInfo;
    for (let y = 0; y < h; y++) {
      let l = Infinity, r = -1;
      for (let x = 0; x < w; x++) {
        if (cleanPhotoMask[y * w + x]) {
          if (x < l) l = x;
          if (x > r) r = x;
        }
      }
      if (l <= r) {
        pRowWidths.push({ y, xLeft: l, xRight: r, w: r - l + 1, runs: rowRunsOf(cleanPhotoMask, w, y) });
        pTop = Math.min(pTop, y);
        pBot = Math.max(pBot, y);
      }
    }
  }

  const rH = rBot >= rTop ? rBot - rTop + 1 : 1;
  const pH = pBot >= pTop ? pBot - pTop + 1 : 1;

  const rMaxOverall = rRowWidths.length ? Math.max(...rRowWidths.map((o) => o.w)) : 1;
  const pMaxOverall = pRowWidths.length ? Math.max(...pRowWidths.map((o) => o.w)) : 1;

  // 3. 照片前景像素 Lab 转换（若提供了 RGBA）
  let pLab = null;
  if (photoMaskInfo?.rgba) {
    pLab = rgbaToLab(photoMaskInfo.rgba, photoMaskInfo.w * photoMaskInfo.h);
  }

  const profile = [];
  for (let k = 0; k < bands; k++) {
    const f0 = k / bands;
    const f1 = (k + 1) / bands;

    // 模型高度映射：+y 向上，故顶端是 maxY，底端是 minY
    const yHigh = +(modelSpan.maxY - f0 * totalPlates).toFixed(1);
    const yLow = +(modelSpan.maxY - f1 * totalPlates).toFixed(1);
    const yPlates = [yLow, yHigh];

    // 该层包含的模型零件
    const partIds = [];
    for (const p of model.parts || []) {
      const def = catalog.parts?.[p.part];
      if (!def) continue;
      const boxes = partBoxes(p, def);
      const inBand = boxes.some((b) => b.y0 < yHigh && b.y1 > yLow);
      if (inBand) partIds.push(p.id);
    }

    // 渲染相对宽度（最大行宽 & 层内均宽，用于识破“单层薄板伪装多层厚砖”）
    let rBandW = 0, rBandSum = 0, rBandRows = 0;
    if (renderMaskInfo) {
      const y0 = Math.round(rTop + f0 * rH);
      const y1 = Math.max(y0 + 1, Math.round(rTop + f1 * rH));
      for (const o of rRowWidths) {
        if (o.y >= y0 && o.y < y1) {
          rBandW = Math.max(rBandW, o.w);
          rBandSum += o.w;
          rBandRows++;
        }
      }
    }
    const modelRelWidth = +(rBandW / rMaxOverall).toFixed(3);
    const modelMeanRelWidth = +(rBandRows ? (rBandSum / rBandRows) / rMaxOverall : modelRelWidth).toFixed(3);

    // 实拍相对宽度（最大行宽 & 层内均宽）
    let pBandW = 0, pBandSum = 0, pBandRows = 0;
    if (photoMaskInfo) {
      const y0 = Math.round(pTop + f0 * pH);
      const y1 = Math.max(y0 + 1, Math.round(pTop + f1 * pH));
      for (const o of pRowWidths) {
        if (o.y >= y0 && o.y < y1) {
          pBandW = Math.max(pBandW, o.w);
          pBandSum += o.w;
          pBandRows++;
        }
      }
    }
    const photoRelWidth = +(pBandW / pMaxOverall).toFixed(3);
    const photoMeanRelWidth = +(pBandRows ? (pBandSum / pBandRows) / pMaxOverall : photoRelWidth).toFixed(3);

    const deltaStuds = +((photoRelWidth - modelRelWidth) * modelSpan.xStuds).toFixed(2);
    // 厚度/填充度失配：当层内最大宽度接近（如薄底板/局部支脚撑满最大宽），但层均宽相差显著时，
    // 直接暴露“实拍是多层厚砖（Brick），而模型只用了单层薄板（Plate）”的致命看图错误
    const thicknessMismatch = +(photoMeanRelWidth - modelMeanRelWidth).toFixed(3);

    // 模型在该层的零件颜色
    const modelColorSet = new Set();
    for (const pid of partIds) {
      const p = model.parts.find((x) => x.id === pid);
      if (!p) continue;
      const colDef = catalog.colors?.[p.color];
      if (colDef) {
        // 将颜色 hex/rgb 转换为粗色类
        let hex = colDef.hex || (colDef.value ? colDef.value.replace('#', '') : '808080');
        if (hex.startsWith('#')) hex = hex.slice(1);
        const r = parseInt(hex.slice(0, 2), 16) || 0;
        const g = parseInt(hex.slice(2, 4), 16) || 0;
        const b = parseInt(hex.slice(4, 6), 16) || 0;
        modelColorSet.add(colorClass(r, g, b));
      }
    }
    const modelColors = [...modelColorSet];

    // 实拍在该层的颜色分布
    const photoColors = [];
    const photoColorRatios = {};
    let photoDominantColor = null;
    if (pLab && photoMaskInfo && cleanPhotoMask) {
      const { w, h } = photoMaskInfo;
      const y0 = Math.round(pTop + f0 * pH);
      const y1 = Math.round(pTop + f1 * pH);
      const votes = new Int32Array(COLOR_CLASS_NAMES.length);
      let count = 0;
      for (let y = y0; y < y1 && y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          if (cleanPhotoMask[i]) {
            const cls = labColorClass(pLab[i * 3], pLab[i * 3 + 1], pLab[i * 3 + 2]);
            votes[cls]++;
            count++;
          }
        }
      }
      if (count > 0) {
        let domVotes = -1;
        for (let c = 0; c < COLOR_CLASS_NAMES.length; c++) {
          const ratio = votes[c] / count;
          photoColorRatios[COLOR_CLASS_NAMES[c]] = +ratio.toFixed(3);
          if (votes[c] > domVotes) { domVotes = votes[c]; photoDominantColor = COLOR_CLASS_NAMES[c]; }
          // 占比超过 8% 即视为该层显著颜色
          if (ratio >= 0.08) {
            photoColors.push(COLOR_CLASS_NAMES[c]);
          }
        }
      }
    }

    const missingColors = photoColors.filter((c) => !modelColors.includes(c));

    // 3.1) 剪影轮廓（P10 形状识别输入）：本带的逐行左右边界 + 连通段。
    //      与既有 deltaStuds 同口径换算成「格」：photoRelWidth * xStuds = 格数 ⇒ studsPerPx = xStuds / 全局最大行宽。
    //      rows 按像素 y 升序（模型顶 → 底），与既有字段一样只增不改。
    const bandSilhouette = (rows, top, height) => {
      if (!rows.length) return [];
      const y0 = Math.round(top + f0 * height);
      const y1 = Math.max(y0 + 1, Math.round(top + f1 * height));
      return rows
        .filter((o) => o.y >= y0 && o.y < y1)
        .map((o) => ({ y: o.y, xLeft: o.xLeft, xRight: o.xRight, w: o.w, runs: o.runs || [] }));
    };
    const silhouette = bandSilhouette(pRowWidths, pTop, pH);
    const modelSilhouette = bandSilhouette(rRowWidths, rTop, rH);
    const bandPlates = +(yHigh - yLow).toFixed(2);

    profile.push({
      band: k + 1,
      totalBands: bands,
      fromTopPct: +(f0 * 100).toFixed(1),
      toTopPct: +(f1 * 100).toFixed(1),
      yPlates,
      parts: partIds,
      photoRelWidth,
      modelRelWidth,
      photoMeanRelWidth,
      modelMeanRelWidth,
      thicknessMismatch,
      deltaStuds,
      photoColors,
      photoColorRatios,
      photoDominantColor,
      modelColors,
      missingColors,
      // ---- P10 新增字段（既有字段的值完全不变）----
      dPlates: bandPlates,
      studsPerPx: +(modelSpan.xStuds / (pMaxOverall || 1)).toFixed(6),
      xStuds: modelSpan.xStuds,
      silhouette,
      modelSilhouette,
    });
  }

  return profile;
}

// ------------------------------------------------------------------ 3.5) 层带截面形状识别（P10）
/**
 * 五类层带截面形状的候选零件表（顺序即优先级，首位为最推荐的替换件）。
 * interlocked-cross 不是单件而是 builder 原语，候选件留空、由 scaffold 注释给出 b.interlockedCross 调用。
 */
export const SHAPE_CANDIDATE_PARTS = {
  slope: ['3039', '3040', '3037', '85984'],
  cslope: ['11477', '15068', '61678'],
  'round-column': ['3062b', '3005'],
  'round-core': ['3941', '4032', '3003'],
  'interlocked-cross': [],
  box: [],
};

/** 形状的中文名（写进 scaffold 注释，避免生成器各处硬编码分支文案） */
export const SHAPE_LABELS = {
  slope: '线性斜坡',
  cslope: '凸弧斜坡',
  'round-column': '圆柱（1×1 圆砖立柱）',
  'round-core': '圆芯柱（2×2 圆砖）',
  'interlocked-cross': '交错咬合十字',
  box: '常规方块',
};

/** 屏幕右方向在世界坐标里的主轴（与 viewer 的 setView 同口径：dir=(sin a, ·, cos a)）。
 *  返回 { axis, sign }：沿屏幕向右移动时，世界 x/z 中哪个轴在增大、增大的方向。 */
function screenRightAxis(azDeg) {
  const a = ((Number(azDeg) || 0) * Math.PI) / 180;
  const rx = Math.cos(a);
  const rz = -Math.sin(a);
  if (Math.abs(rx) >= Math.abs(rz)) {
    return { axis: 'x', sign: rx >= 0 ? 1 : -1, diagonal: Math.abs(rx) - Math.abs(rz) < 0.2 };
  }
  return { axis: 'z', sign: rz >= 0 ? 1 : -1, diagonal: Math.abs(rz) - Math.abs(rx) < 0.2 };
}

/**
 * 顶/底正交掩膜的十字截面度量（旋转不变）。
 *
 * 判据来源：把前景的「径向最大半径」按极角展开后，十字截面的 45° 对角方向明显比 0/90° 主臂方向短，
 * 而方块/矩形/圆盘的对角与主臂几乎等长。为了避免照片里模型斜放 45° 导致误判，
 * 先用 4 阶傅里叶相位对齐主轴，再只在「相位 + k·90°」与「相位 + 45° + k·90°」两组方向取样。
 */
function orthoCrossMetrics(maskInfo) {
  if (!maskInfo || !maskInfo.mask || !maskInfo.w || !maskInfo.h) return null;
  const { mask, w, h } = maskInfo;
  let minX = w, maxX = -1, minY = h, maxY = -1, fg = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      fg++;
    }
  }
  if (!fg) return null;
  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;

  const S = 72;
  const R = Math.hypot(bw, bh) / 2 || 1;
  const maxR = new Float64Array(S);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (!mask[y * w + x]) continue;
      const dx = x - cx;
      const dy = y - cy;
      let a = Math.atan2(dy, dx);
      if (a < 0) a += 2 * Math.PI;
      const k = Math.min(S - 1, Math.floor((a / (2 * Math.PI)) * S));
      const r = Math.hypot(dx, dy) / R;
      if (r > maxR[k]) maxR[k] = r;
    }
  }
  const prof = Array.from(maxR);
  const positive = prof.filter((v) => v > 0);
  const floor = positive.length ? Math.min(...positive) : 0;
  for (let i = 0; i < S; i++) if (prof[i] <= 0) prof[i] = floor;
  const pmax = Math.max(...prof) || 1;
  const norm = prof.map((v) => v / pmax);

  // 4 阶傅里叶相位：“十字臂”所在方向的相位（臂最长的方向）
  let c4 = 0, s4 = 0;
  for (let i = 0; i < S; i++) {
    const t = ((i + 0.5) / S) * 2 * Math.PI;
    c4 += norm[i] * Math.cos(4 * t);
    s4 += norm[i] * Math.sin(4 * t);
  }
  const phase = Math.atan2(s4, c4) / 4;
  const atDeg = (deg) => {
    let a = ((deg * Math.PI) / 180) % (2 * Math.PI);
    if (a < 0) a += 2 * Math.PI;
    return norm[Math.min(S - 1, Math.floor((a / (2 * Math.PI)) * S))];
  };
  const armRatios = [0, 90, 180, 270].map((d) => atDeg((phase * 180) / Math.PI + d));
  const diagRatios = [45, 135, 225, 315].map((d) => atDeg((phase * 180) / Math.PI + d));
  const armRatio = medianOf(armRatios);
  const diagRatio = medianOf(diagRatios);

  const fillOf = (x0, y0, x1, y1) => {
    let f = 0, n = 0;
    for (let y = Math.max(minY, Math.round(y0)); y <= Math.min(maxY, Math.round(y1)); y++) {
      for (let x = Math.max(minX, Math.round(x0)); x <= Math.min(maxX, Math.round(x1)); x++) {
        n++;
        if (mask[y * w + x]) f++;
      }
    }
    return n ? f / n : 0;
  };
  const cw = Math.max(2, Math.round(bw * 0.16));
  const ch = Math.max(2, Math.round(bh * 0.16));
  const centerFill = fillOf(cx - cw / 2, cy - ch / 2, cx + cw / 2, cy + ch / 2);
  const kw = Math.max(2, Math.round(bw * 0.18));
  const kh = Math.max(2, Math.round(bh * 0.18));
  const cornerFill = medianOf([
    fillOf(minX, minY, minX + kw, minY + kh),
    fillOf(maxX - kw, minY, maxX, minY + kh),
    fillOf(minX, maxY - kh, minX + kw, maxY),
    fillOf(maxX - kw, maxY - kh, maxX, maxY),
  ]);

  return {
    bbox: { w: bw, h: bh },
    aspect: +(Math.min(bw, bh) / Math.max(bw, bh)).toFixed(3),
    bboxFill: +(fg / (bw * bh)).toFixed(3),
    centerFill: +centerFill.toFixed(3),
    cornerFill: +cornerFill.toFixed(3),
    armRatio: +armRatio.toFixed(3),
    diagRatio: +diagRatio.toFixed(3),
    diagToArm: +(diagRatio / (armRatio || 1)).toFixed(3),
  };
}

/** 单个色带的截面形状识别（纯函数，不读文件、不渲染） @private */
function classifyLayerShapeUncached(band, opts) {
  const b = band || {};
  const yPlates = Array.isArray(b.yPlates) ? b.yPlates.map(Number) : null;
  const dPlates = Number.isFinite(opts.dPlates)
    ? opts.dPlates
    : (Number.isFinite(b.dPlates) ? b.dPlates
      : (yPlates && yPlates.length === 2 ? Math.abs(yPlates[1] - yPlates[0]) : 0));
  // 剪影宽度单位：像素 -> 格。调用方不给 studsPerPx 时视为「已在格单位」（合成数据/已归一化的调用方）。
  const scale = Number.isFinite(opts.studsPerPx)
    ? opts.studsPerPx
    : (Number.isFinite(b.studsPerPx) ? b.studsPerPx : 1);
  const sil = (Array.isArray(b.silhouette) ? b.silhouette : [])
    .filter((r) => r && Number.isFinite(Number(r.w)))
    .map((r) => ({
      y: Number(r.y),
      xLeft: Number(r.xLeft),
      xRight: Number(r.xRight),
      w: Number(r.w) * scale,
      runs: Array.isArray(r.runs)
        ? r.runs.map((q) => Number(typeof q === 'object' && q ? q.w : q) * scale).filter((v) => Number.isFinite(v))
        : null,
    }))
    .sort((p, q) => p.y - q.y);
  const xStuds = Number.isFinite(opts.xStuds) ? opts.xStuds : Number(b.xStuds);

  // 正交截面度量（可传原始 maskInfo，也可传已经算好的度量对象）
  let cross = null;
  if (opts.orthoMask) {
    cross = opts.orthoMask.mask ? orthoCrossMetrics(opts.orthoMask) : opts.orthoMask;
  } else if (b.crossSection) {
    cross = b.crossSection;
  }

  // ---- ① 十字截面：中心有核、四角留空、对角半径显著短于主臂
  //
  // 关键前置：正交图是**整模**的顶/底投影，只能代表被它正对着的那一层（顶视 → 最顶带，底视 → 最底带）。
  // 中间色带的截面在正交图里根本看不到，如果把它们也套用十字判据，会把一个正常的中段误判成十字。
  // 因此：
  //   · 调用方给了 opts.orthoBand 时，只有 b.band === orthoBand 才允许走十字分支；
  //   · 未给 orthoBand、但 band 自带 fromTopPct/toTopPct 时，只有最顶带或最底带才承认；
  //   · 两者都没有（调用方明确把「这一层的正交掩膜」直接传进来，如合成单测）时直接承认。
  let crossApplies = !!cross;
  if (crossApplies && Number.isFinite(opts.orthoBand)) {
    crossApplies = Number(b.band) === Number(opts.orthoBand);
  } else if (crossApplies) {
    const hasTopPct = Number.isFinite(b.fromTopPct);
    const hasBotPct = Number.isFinite(b.toTopPct);
    if (hasTopPct || hasBotPct) {
      const isTopBand = hasTopPct && Number(b.fromTopPct) <= 0.5;
      const isBottomBand = hasBotPct && Number(b.toTopPct) >= 99.5;
      crossApplies = isTopBand || isBottomBand;
    }
  }
  if (cross && Number.isFinite(cross.diagToArm) && crossApplies) {
    const solidCore = (cross.centerFill ?? 1) >= 0.8;
    const cornersEmpty = (cross.cornerFill ?? 0) <= 0.7;
    const diagShort = cross.diagToArm <= 0.68;
    const notSolidBox = (cross.bboxFill ?? 1) <= 0.8;
    const squarish = (cross.aspect ?? 1) >= 0.72;
    if (solidCore && cornersEmpty && diagShort && notSolidBox && squarish) {
      return {
        shapeHint: 'interlocked-cross',
        candidateParts: [],
        confidence: +Math.min(0.95, 0.55 + (0.68 - cross.diagToArm) * 1.2).toFixed(2),
        reason: `顶/底正交截面呈「中心核 + 四向悬臂」：中心填充 ${cross.centerFill}、四角填充 ${cross.cornerFill}、`
          + `对角/主臂半径比 ${cross.diagToArm}（≤0.68 即四角留空）、包围盒填充 ${cross.bboxFill}`
          + ' → 用 b.interlockedCross(...) 交替穿芯咬合，而不是实心铺满',
        crossSection: cross,
      };
    }
  }

  // ---- ② 斜坡族：层带足够高、自上而下单调变宽、总收缩量显著
  const stats = (() => {
    if (sil.length < 3) return null;
    const n = sil.length;
    const q = Math.max(1, Math.round(n * 0.2));
    // 剪影数组按像素 y 升序 = 从模型顶部到底部
    const topW = medianOf(sil.slice(0, q).map((r) => r.w));
    const botW = medianOf(sil.slice(-q).map((r) => r.w));
    const midW = medianOf(sil.slice(Math.floor(n * 0.4), Math.ceil(n * 0.6)).map((r) => r.w));
    const envW = Math.max(...sil.map((r) => r.w));
    let nonDecreasing = 0;
    for (let i = 0; i + 1 < n; i++) {
      if (sil[i + 1].w >= sil[i].w - 0.15) nonDecreasing++;
    }
    const monoRatio = nonDecreasing / Math.max(1, n - 1);
    const shrink = botW - topW;
    const midDev = midW - (topW + botW) / 2;
    // 线性拟合残差：真正沿高度线性收缩的斜坡，逐行宽度对 t 的直线拟合残差应很小。
    // 这一步把「中部鼓起的灯笼顶盖」这类非斜坡剪影排除掉（它们单调性不足、残差大）。
    let lineRms = NaN;
    if (n >= 4 && Number.isFinite(shrink) && shrink > 1e-6) {
      let st = 0, se = 0, stt = 0, ste = 0;
      for (let i = 0; i < n; i++) {
        const t = i / (n - 1);
        const e = sil[i].w;
        st += t; se += e; stt += t * t; ste += t * e;
      }
      const den = n * stt - st * st;
      if (Math.abs(den) > 1e-9) {
        const slopeB = (n * ste - st * se) / den;
        const interceptA = (se - slopeB * st) / n;
        let acc = 0;
        for (let i = 0; i < n; i++) {
          const t = i / (n - 1);
          const r = sil[i].w - (interceptA + slopeB * t);
          acc += r * r;
        }
        lineRms = Math.sqrt(acc / n);
      }
    }
    // 单侧/双侧收缩：比较左右边界各自的内收量（缺少边界数据时为 NaN，由下游退回 symmetric）
    const leftTop = medianOf(sil.slice(0, q).map((r) => r.xLeft));
    const leftBot = medianOf(sil.slice(-q).map((r) => r.xLeft));
    const rightTop = medianOf(sil.slice(0, q).map((r) => r.xRight));
    const rightBot = medianOf(sil.slice(-q).map((r) => r.xRight));
    const insetLeft = (leftTop - leftBot) * scale;
    const insetRight = (rightBot - rightTop) * scale;
    return { topW, botW, midW, envW, monoRatio, shrink, midDev, lineRms, insetLeft, insetRight };
  })();

  if (stats && dPlates >= 2 && stats.shrink >= 0.8 && stats.monoRatio >= 0.9) {
    const shrink = stats.shrink;
    // 凸弧判据：中点宽度相对「首尾均值」的外凸量，按总收缩量归一化（线性 taper 该比值≈0）
    const convexTol = Math.max(0.25, 0.09 * shrink);
    // 线性判据：直线拟合残差相对收缩量足够小（台阶式收缩也会被当成线性斜坡，这是有意的）
    const linearResidTol = Math.max(0.12, 0.05 * shrink);
    const isLinear = Number.isFinite(stats.lineRms) && stats.lineRms <= linearResidTol;
    const shapeHint = !isLinear && stats.midDev > convexTol ? 'cslope' : 'slope';
    // 收缩方向：单侧内收 -> 该侧的世界方向；两侧都内收（或边界数据缺失）-> symmetric
    const insetL = stats.insetLeft;
    const insetR = stats.insetRight;
    const haveInsets = Number.isFinite(insetL) && Number.isFinite(insetR);
    const bothSides = !haveInsets || (insetL >= 0.4 * shrink && insetR >= 0.4 * shrink);
    let slopeDir;
    let dirNote = '';
    if (bothSides) {
      slopeDir = 'symmetric';
      dirNote = haveInsets ? '左右两侧同时向内收' : '缺少左右边界数据，按对称收缩处理';
    } else {
      const contractingLeft = insetL > insetR;
      const ax = screenRightAxis(opts.azimuth ?? b.azimuth ?? 0);
      // 屏幕左侧对应「屏幕向右」的负方向
      const dirSign = contractingLeft ? -ax.sign : ax.sign;
      slopeDir = (dirSign > 0 ? '+' : '-') + ax.axis;
      dirNote = `画面${contractingLeft ? '左' : '右'}侧向内收 → 世界 ${slopeDir}（机位 az=${opts.azimuth ?? b.azimuth ?? 0}°，`
        + `屏幕向右 = ${ax.sign > 0 ? '+' : '-'}${ax.axis}）`;
      if (ax.diagonal) dirNote += '；注意：该机位接近 45° 斜视，方向按投影主轴给出、需要人工复核';
    }
    const confidence = shapeHint === 'cslope'
      ? +(0.62 + Math.min(0.3, (stats.midDev / Math.max(0.3, shrink)) * 0.3)).toFixed(2)
      : +(0.62 + Math.min(0.3, (1 - stats.lineRms / Math.max(0.12, linearResidTol)) * 0.3)).toFixed(2);
    const sharpness = shapeHint === 'cslope'
      ? '中点明显外凸（凸弧）'
      : `中点≈首尾均值（线性/台阶，直线拟合残差 ${stats.lineRms.toFixed(2)} 格）`;
    return {
      shapeHint,
      slopeDir,
      candidateParts: [...SHAPE_CANDIDATE_PARTS[shapeHint]],
      confidence: Math.max(0.4, Math.min(0.99, Number.isFinite(confidence) ? confidence : 0.6)),
      reason: `${dPlates.toFixed(1)} 片高的色带自上而下由 ${stats.topW.toFixed(2)} 格增宽到 ${stats.botW.toFixed(2)} 格`
        + `（收缩 ${shrink.toFixed(2)} 格，单调变宽率 ${(stats.monoRatio * 100).toFixed(0)}%，${sharpness}，`
        + `midDev=${stats.midDev.toFixed(2)}）；${dirNote}`,
    };
  }

  // ---- ③ 圆砖族：细长（Δy ≥ 6 片）+ 周期 3 片的缩颈 或 多股细立柱（笼状）
  if (dPlates >= 6 && sil.length >= 6) {
    const narrowAll = [];
    for (const r of sil) {
      const list = r.runs && r.runs.length ? r.runs : [r.w];
      for (const v of list) if (Number.isFinite(v) && v > 0) narrowAll.push(v);
    }
    const envW = stats ? stats.envW : Math.max(...sil.map((r) => r.w));
    const slim = narrowAll.filter((v) => v <= Math.max(0.62 * envW, 0.62 * envW));
    const elementW = slim.length >= Math.max(4, Math.round(sil.length * 0.4)) ? medianOf(slim) : medianOf(narrowAll);
    // 每行的「细柱宽度」序列（取该行最细的连通段），用于周期 3 片缩颈折叠
    const series = [];
    for (const r of sil) {
      const list = r.runs && r.runs.length ? r.runs : [r.w];
      const v = Math.min(...list.filter((q) => Number.isFinite(q) && q > 0));
      if (Number.isFinite(v)) series.push({ y: r.y, w: v });
    }
    let neckDip = 0;
    let neckEta = 0;
    let rowsPerPlate = 0;
    if (series.length >= 6 && dPlates > 0) {
      rowsPerPlate = series.length / dPlates;
      const B = 12;
      const sums = new Array(B).fill(0);
      const cnt = new Array(B).fill(0);
      const y0 = series[0].y;
      for (const sp of series) {
        const plate = (sp.y - y0) / rowsPerPlate;
        let ph = plate % 3;
        if (ph < 0) ph += 3;
        const bin = Math.min(B - 1, Math.floor((ph / 3) * B));
        sums[bin] += sp.w;
        cnt[bin]++;
      }
      const means = sums.map((v, i) => (cnt[i] ? v / cnt[i] : NaN)).filter((v) => Number.isFinite(v));
      if (means.length >= 6) {
        // 注意：series 的元素是 { y, w } 对象，取方差必须用 v.w（写成 (v - grand) 会得到 NaN，
        // 让 η² 恒为 NaN 从而永远判不出缩颈 —— 这是最容易写错的一处）。
        const grand = series.reduce((acc, v) => acc + v.w, 0) / series.length;
        const between = means.reduce((acc, v) => acc + (v - grand) ** 2, 0) / means.length;
        const total = series.reduce((acc, v) => acc + (v.w - grand) ** 2, 0) / series.length;
        neckDip = Math.max(...means) - Math.min(...means);
        neckEta = total > 1e-9 ? between / total : 0;
      }
    }
    const multiRunRows = sil.filter((r) => Array.isArray(r.runs) && r.runs.length >= 2).length;
    const cage = multiRunRows >= Math.max(3, Math.round(sil.length * 0.5)) && elementW <= 0.62 * envW;
    // 缩颈判据：相位折叠后「层间方差 / 总方差」η² 高（波动确实以 3 片为周期），且峰谷差可达 0.05 格
    const necking = neckDip >= 0.05 && neckEta >= 0.25;
    if (necking || cage) {
      // 1×1 与 2×2 的分界：投影+抗锯齿后 1 格细柱实测可达 ~1.5-1.9 格（v10 立柱实测 1.83 格），故用 0.9/1.7 双阈值：
      // ≤0.9 明确是 1 格；1.7 以内按 1 格处理（细柱投影上界）；再往上按 2 格。
      const widthClass = elementW <= 1.7 ? 1 : elementW <= 2.9 ? 2 : Math.round(elementW);
      const isCore = widthClass >= 2;
      const shapeHint = isCore ? 'round-core' : 'round-column';
      const otherParts = isCore ? SHAPE_CANDIDATE_PARTS['round-column'] : SHAPE_CANDIDATE_PARTS['round-core'];
      const evidence = [];
      if (necking) evidence.push(`周期 3 片缩颈 ${neckDip.toFixed(2)} 格（η²=${neckEta.toFixed(2)}，每片 ${rowsPerPlate.toFixed(1)} 行）`);
      if (cage) evidence.push(`笼状细柱 ${multiRunRows}/${sil.length} 行含 ≥2 条独立竖柱（最细 ${elementW.toFixed(2)} 格 vs 外沿 ${envW.toFixed(2)} 格）`);
      const confidence = +Math.min(0.9, 0.5 + (necking ? 0.2 : 0) + (cage ? 0.15 : 0) + Math.min(0.1, Math.max(0, 2 - Math.abs(elementW - widthClass)) * 0.1)).toFixed(2);
      return {
        shapeHint,
        candidateParts: [...SHAPE_CANDIDATE_PARTS[shapeHint]],
        // 命中「笼状细柱」时往往同层既有 1×1 立柱又有 2×2 芯柱，把另一族作为次级候选一并给出
        extraCandidates: cage ? [...otherParts] : [],
        elementWidth: +elementW.toFixed(2),
        confidence,
        reason: `${dPlates.toFixed(1)} 片高的色带识别为 ${widthClass}×${widthClass} 竖直圆构件（实测细构件宽 ${elementW.toFixed(2)} 格）；`
          + evidence.join('；'),
      };
    }
  }

  // ---- ④ 其余：常规方块
  return {
    shapeHint: 'box',
    candidateParts: [],
    confidence: sil.length ? 0.5 : 0.3,
    reason: sil.length
      ? `${dPlates.toFixed(1)} 片高的色带剪影既无显著单调收缩（顶 ${(stats ? stats.topW : NaN).toFixed(2)} 格 / 底 ${(stats ? stats.botW : NaN).toFixed(2)} 格），也无细柱/缩颈特征，按常规方块铺砌`
      : '无剪影轮廓数据（未提供 silhouette），按常规方块铺砌',
  };
}

/**
 * classifyLayerShape：把一条 layerProfile 色带的剪影轮廓判成五类截面形状之一。
 *
 * 输入 band：
 *   { yPlates:[lo,hi], xStuds?, dPlates?, studsPerPx?, silhouette: [{ y, xLeft, xRight, w, runs? }], parts?, crossSection? }
 *   · silhouette 由 computeLayerProfile 产出：按像素 y 升序（模型顶 → 底），xLeft/xRight/w 为像素坐标/宽度，
 *     runs 为该行各前景连通段的像素宽度；若给了 studsPerPx（computeLayerProfile 会写）则换算成格，
 *     否则视为「已经以格为单位」（合成数据用）。
 *   · yPlates 提供层带高度，Δy < 2 片不可能构成斜坡、Δy < 6 片不可能构成多层圆砖立柱。
 * 输入 opts：
 *   { studsPerPx?, dPlates?, xStuds?, azimuth?, orthoMask? | crossSection? }
 *   · orthoMask 是顶/底正交照片的 maskInfo（{ mask, w, h }），也接受预先算好的度量对象。
 *
 * 返回 { shapeHint, slopeDir?, candidateParts: [...], extraCandidates?: [...], confidence, reason, ... }。
 * 判定顺序：十字截面 → 斜坡族 → 圆砖族 → 常规方块（越specific 越先判）。
 */
export function classifyLayerShape(band, opts = {}) {
  return classifyLayerShapeUncached(band || {}, opts || {});
}

