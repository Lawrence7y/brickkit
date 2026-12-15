/**
 * @fileoverview 相机透视配准、单对打分缓存、三联图输出、2D-3D 零件归因与结构一票否决门禁。
 */

import crypto from 'crypto';
import { colorClassImage, padMask, maskCentroid, maskBBox, shiftedIoU, scaledShiftedIoU, rgbHistogram, colorClassHistogram, maskAspect, computePositionMetrics, aspectSim, cosineSim, gridStructureSim, internalEdgeSim, jointScore, COLOR_CLASS_NAMES, normalizePhotoWhiteBalance } from './metrics.js';
import { MASK_HEIGHT, MASK_IMPL_VERSION, extractRenderMask, extractPhotoMask, loadSharp } from './mask-extract.js';
import { extractManualMask } from './manual-mask.js';
import { PLATE } from '../core.js';
import { computeModelOrthoProjection } from '../cpu-raster.js';

function registerCameraPerspective(A, B, ma, mb, W, H, ca, cb, scale, areaA) {
  let x0 = W, y0 = H, x1 = 0, y1 = 0;
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      if (ma[row + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  x0 = Math.max(0, x0 - 24);
  y0 = Math.max(0, y0 - 24);
  x1 = Math.min(W - 1, x1 + 24);
  y1 = Math.min(H - 1, y1 + 24);
  const bw = Math.max(1, x1 - x0), bh = Math.max(1, y1 - y0);

  // Stage 1: 全局平移 + 平面微滚转 + 各向异性倾角缩放
  let bestP = { dx: 0, dy: 0, theta: 0, kx: 1, ky: 1 };
  const evalGlobal = (p) => {
    const c = Math.cos(p.theta), s = Math.sin(p.theta);
    const sx = scale * p.kx, sy = scale * p.ky;
    let inter = 0, union = 0;
    for (let y = y0; y <= y1; y += 2) {
      const row = y * W;
      const dy = y - ca.y - p.dy;
      for (let x = x0; x <= x1; x += 2) {
        const a = ma[row + x];
        const dx = x - ca.x - p.dx;
        const rx = dx * c + dy * s;
        const ry = -dx * s + dy * c;
        const qx = Math.round(cb.x + rx / sx);
        const qy = Math.round(cb.y + ry / sy);
        const b = (qx >= 0 && qx < B.w && qy >= 0 && qy < B.h) ? B.mask[qy * B.w + qx] : 0;
        if (a || b) {
          union++;
          if (a && b) inter++;
        }
      }
    }
    return union > 0 ? inter / union : 0;
  };
  let bestS = evalGlobal(bestP);
  for (const round of [0, 1]) {
    const steps = round === 0
      ? [['dx', 4, -20, 20], ['dy', 4, -20, 20], ['theta', 0.025, -0.14, 0.14], ['kx', 0.03, 0.85, 1.15], ['ky', 0.03, 0.85, 1.15]]
      : [['dx', 1, -20, 20], ['dy', 1, -20, 20], ['theta', 0.008, -0.14, 0.14], ['kx', 0.01, 0.85, 1.15], ['ky', 0.01, 0.85, 1.15]];
    for (const [k, st, mn, mx] of steps) {
      for (const dir of [-1, 1]) {
        while (true) {
          const v = Math.max(mn, Math.min(mx, bestP[k] + dir * st));
          if (v === bestP[k]) break;
          const cand = { ...bestP, [k]: v };
          const sc = evalGlobal(cand);
          if (sc > bestS + 1e-5) {
            bestS = sc;
            bestP = cand;
          } else break;
        }
      }
    }
  }

  // Stage 2: 多尺度平滑双线性控制网格（G = 6 -> 12 -> 20），带邻域平滑正则与色类匹配引导
  if (!A.classes) A.classes = colorClassImage(A.rgba, A.w * A.h);
  let G = 6;
  let gx = new Float32Array(G * G), gy = new Float32Array(G * G);
  // sampleGrid 返回 {x,y} 会**每次分配一个对象**——它在 evalPatch 的最内层每像素调用一次，
  // 是整个 diff 里 CPU 自耗最高的函数（实测 evalPatch 15.2 s / 111.7 s）。改成
  // 把两个分量写进调用方的临时变量（sxOut/syOut），算术表达式一字不改，结果逐位相同。
  const SG = { x: 0, y: 0 };
  const sampleGrid = (u, v, gSize, arrX, arrY) => {
    const fx = Math.max(0, Math.min(gSize - 1.0001, u * (gSize - 1)));
    const fy = Math.max(0, Math.min(gSize - 1.0001, v * (gSize - 1)));
    const ix = Math.floor(fx), iy = Math.floor(fy);
    const tx = fx - ix, ty = fy - iy;
    const i00 = iy * gSize + ix, i10 = i00 + 1, i01 = i00 + gSize, i11 = i01 + 1;
    const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
    SG.x = w00 * arrX[i00] + w10 * arrX[i10] + w01 * arrX[i01] + w11 * arrX[i11];
    SG.y = w00 * arrY[i00] + w10 * arrY[i10] + w01 * arrY[i01] + w11 * arrY[i11];
    return SG;
  };
  const upsampleGrid = (oldG, arrX, arrY, newG) => {
    const ngx = new Float32Array(newG * newG), ngy = new Float32Array(newG * newG);
    for (let j = 0; j < newG; j++) {
      for (let i = 0; i < newG; i++) {
        const g = sampleGrid(i / (newG - 1), j / (newG - 1), oldG, arrX, arrY);
        ngx[j * newG + i] = g.x;
        ngy[j * newG + i] = g.y;
      }
    }
    return [ngx, ngy];
  };

  const c = Math.cos(bestP.theta), s = Math.sin(bestP.theta);
  const sx = scale * bestP.kx, sy = scale * bestP.ky;
  let s1AreaB = 0, s1Inter = 0, s1Union = 0;
  for (let y = 0; y < H; y++) {
    const row = y * W;
    const dy = y - ca.y - bestP.dy;
    for (let x = 0; x < W; x++) {
      const dx = x - ca.x - bestP.dx;
      const rx = dx * c + dy * s;
      const ry = -dx * s + dy * c;
      const qx = Math.round(cb.x + rx / sx);
      const qy = Math.round(cb.y + ry / sy);
      const a = ma[row + x];
      const b = (qx >= 0 && qx < B.w && qy >= 0 && qy < B.h) ? B.mask[qy * B.w + qx] : 0;
      if (b) s1AreaB++;
      if (a || b) {
        s1Union++;
        if (a && b) s1Inter++;
      }
    }
  }
  const s1IoU = s1Union > 0 ? s1Inter / s1Union : 0;

  for (const [nextG, maxD, deltas] of [[6, 18, [6, 3, 1.5]], [12, 20, [4, 2, 1]], [20, 22, [3, 1.5, 0.75]]]) {
    if (nextG !== G) {
      [gx, gy] = upsampleGrid(G, gx, gy, nextG);
      G = nextG;
    }
    const cellW = bw / (G - 1), cellH = bh / (G - 1);
    const evalPatch = (ci, cj, du, dv) => {
      const px0 = Math.max(x0, Math.floor(x0 + (ci - 1) * cellW));
      const px1 = Math.min(x1, Math.ceil(x0 + (ci + 1) * cellW));
      const py0 = Math.max(y0, Math.floor(y0 + (cj - 1) * cellH));
      const py1 = Math.min(y1, Math.ceil(y0 + (cj + 1) * cellH));
      const idx = cj * G + ci;
      const oldX = gx[idx], oldY = gy[idx];
      gx[idx] = du;
      gy[idx] = dv;
      let match = 0, mismatch = 0;
      for (let y = py0; y <= py1; y += 2) {
        const v = (y - y0) / bh;
        const row = y * W;
        const dy = y - ca.y - bestP.dy;
        for (let x = px0; x <= px1; x += 2) {
          const u = (x - x0) / bw;
          const g = sampleGrid(u, v, G, gx, gy);
          const ox = g.x, oy = g.y;
          const dx = x - ca.x - bestP.dx;
          const rx = dx * c + dy * s;
          const ry = -dx * s + dy * c;
          const qx = Math.round(cb.x + rx / sx + ox);
          const qy = Math.round(cb.y + ry / sy + oy);
          const a = ma[row + x];
          const inB = qx >= 0 && qx < B.w && qy >= 0 && qy < B.h;
          const b = inB ? B.mask[qy * B.w + qx] : 0;
          if (a && b) {
            match += 1;
            if (x < A.w && y < A.h && A.classes[y * A.w + x] === B.classes[qy * B.w + qx]) match += 0.15;
          } else if (a !== b) {
            mismatch += 1;
          }
        }
      }
      let smoothPen = 0, ncnt = 0;
      for (const [di, dj] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const ni = ci + di, nj = cj + dj;
        if (ni >= 0 && ni < G && nj >= 0 && nj < G) {
          const nidx = nj * G + ni;
          smoothPen += Math.hypot(du - gx[nidx], dv - gy[nidx]);
          ncnt++;
        }
      }
      gx[idx] = oldX;
      gy[idx] = oldY;
      return match - 0.85 * mismatch - 0.30 * (ncnt ? smoothPen / ncnt : 0);
    };
    for (const d of deltas) {
      for (let cj = 0; cj < G; cj++) {
        for (let ci = 0; ci < G; ci++) {
          const idx = cj * G + ci;
          let curScore = evalPatch(ci, cj, gx[idx], gy[idx]);
          for (const [ddx, ddy] of [[-d, 0], [d, 0], [0, -d], [0, d], [-d, -d], [d, d], [-d, d], [d, -d]]) {
            const ndu = Math.max(-maxD, Math.min(maxD, gx[idx] + ddx));
            const ndv = Math.max(-maxD, Math.min(maxD, gy[idx] + ddy));
            const sc = evalPatch(ci, cj, ndu, ndv);
            if (sc > curScore + 1e-4) {
              curScore = sc;
              gx[idx] = ndu;
              gy[idx] = ndv;
            }
          }
        }
      }
    }
  }

  const mapPoint = (x, y) => {
    let ox = 0, oy = 0;
    if (x >= x0 && x <= x1 && y >= y0 && y <= y1) {
      const g = sampleGrid((x - x0) / bw, (y - y0) / bh, G, gx, gy);
      ox = g.x; oy = g.y;
    }
    const dx = x - ca.x - bestP.dx, dy = y - ca.y - bestP.dy;
    const rx = dx * c + dy * s;
    const ry = -dx * s + dy * c;
    const qx = Math.round(cb.x + rx / sx + ox);
    const qy = Math.round(cb.y + ry / sy + oy);
    return [qx, qy];
  };

  let useStage2 = true;
  const evalWarped = () => {
    const nmask = new Uint8Array(W * H);
    const nrgba = new Uint8Array(W * H * 4);
    const nclasses = new Uint8Array(W * H);
    let areaBOut = 0, inter = 0, union = 0;
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const [qx, qy] = mapPoint(x, y);
        const a = ma[row + x];
        let b = 0;
        if (qx >= 0 && qx < B.w && qy >= 0 && qy < B.h) {
          const si = qy * B.w + qx, di = row + x;
          if (B.mask[si]) {
            b = 1;
            areaBOut++;
            nmask[di] = 1;
            nclasses[di] = B.classes[si];
            nrgba[di * 4] = B.rgba[si * 4];
            nrgba[di * 4 + 1] = B.rgba[si * 4 + 1];
            nrgba[di * 4 + 2] = B.rgba[si * 4 + 2];
            nrgba[di * 4 + 3] = B.rgba[si * 4 + 3];
          }
        }
        if (a || b) {
          union++;
          if (a && b) inter++;
        }
      }
    }
    return { nmask, nrgba, nclasses, areaBOut, inter, iou: union > 0 ? inter / union : 0 };
  };

  let warped = evalWarped();
  // 防止 Stage 2 非刚性网格靠局部膨胀强行填平 B 的内部缺失孔洞（必须近似守恒 Stage 1 前景面积）
  const areaGain = warped.areaBOut - s1AreaB;
  const interGain = warped.inter - s1Inter;
  if (areaGain > s1AreaB * 0.008 && areaGain > 0.75 * Math.max(1, interGain)) {
    useStage2 = false;
    gx.fill(0);
    gy.fill(0);
    warped = evalWarped();
  }
  const { nmask, nrgba, nclasses } = warped;
  return {
    B: {
      mask: nmask,
      rgba: nrgba,
      classes: nclasses,
      w: W,
      h: H,
      maskConfidence: B.maskConfidence,
      degraded: B.degraded,
      hist: B.hist,
    },
    origB: B,
    origW: B.w,
    origH: B.h,
    params: bestP,
    stage2Used: useStage2,
    stage2Gain: useStage2 ? Math.max(0, warped.iou - s1IoU) : 0,
    mapPoint,
  };
}

/** 照片掩膜已预提取时，与一张渲染图打分（内部用：roll/方位角扫描时避免重复解码照片）。
 *  返回 score = 旧公式（sweep 模式沿用）；jointScore = 联合总分（joint/fixed 模式）；
 *  照片侧粗色类在 A 上记忆化（同一照片反复打分时只算一次）。 */
export async function pairWith(A, renderBuf, { height = MASK_HEIGHT, prepared = null, fast = false, structureMode = null } = {}) {
  let B = prepared || await prepareRender(renderBuf, { height });
  const W = Math.max(A.w, B.w), H = Math.max(A.h, B.h);
  const ma = padMask(A.mask, A.w, A.h, W, H);
  let mb = padMask(B.mask, B.w, B.h, W, H);
  const ca = maskCentroid(ma, W, H);
  let cb = maskCentroid(mb, W, H);
  let areaA = 0, areaB = 0;
  for (let i = 0; i < ma.length; i++) { areaA += ma[i]; areaB += mb[i]; }
  // 尺度归一：按掩膜面积比对渲染掩膜缩放（夹在 0.25~4，避免极端情况下退化）
  const rawScale = ca && cb ? Math.min(4, Math.max(0.25, Math.sqrt(areaA / Math.max(1, areaB)))) : 1;
  let scale = rawScale;
  let silhouetteIoURaw = ca && cb ? shiftedIoU(ma, mb, W, H, Math.round(ca.x - cb.x), Math.round(ca.y - cb.y)) : 0;
  let silhouetteIoU = ca && cb ? scaledShiftedIoU(ma, mb, W, H, ca, cb, scale) : 0;
  // 配准前的轮廓 IoU：质心对齐 + 面积比尺度归一，但**还没**启用相机透视/视差配准。
  // 这是「原始轮廓重合」的唯一口径——配准一旦被采纳，silhouetteIoU 会被 regIoU 覆盖，
  // 事后就无法把「轮廓本身不重合」与「配准没帮上忙」分开（第九轮混在一起算，见 M10 报告）。
  const iouPreRegistration = silhouetteIoU;
  // 更原始的一级：只做质心平移（不缩放），即旧口径的 silhouetteIoURaw。
  // 它原本在配准采纳时会被覆盖成 regIoU，这里先留一份，避免"原始重合度"事后不可查。
  const iouUnnormalized = silhouetteIoURaw;
  if (A.whiteBalance !== false && !A.__wbChecked) {
    A.__wbChecked = true;
    const wb = normalizePhotoWhiteBalance(A.rgba, A.w, A.h, A.mask, {
      liftExposure: Boolean(A.whiteBalance === true || A.maskPath === 'white-bg-rescue'),
    });
    A.whiteBalanceInfo = { applied: wb.applied, gains: wb.gains, bgMedianRgb: wb.bgMedianRgb };
    A.colorRgba = wb.applied ? wb.rgba : A.rgba;
  }
  const photoColorRgba = A.colorRgba || A.rgba;
  if (!A.classes) A.classes = colorClassImage(photoColorRgba, A.w * A.h);
  // ---- 照片侧（A 侧）不变量：只由 A 自身决定，对同一张照片在 28 次姿态配对中完全重复 ----
  // 这段是 diff 里最热的 CPU 之一（照片 683×512、像素 35 万）：rgbHistogram / colorClassHistogram
  // / maskAspect / padMask(A.classes) 与 A 逐像素绑定，与渲染图（B）无关。
  // 挂在 A 对象上记忆化（A 由 extractPhotoMask 缓存持有，生命周期与照片缓存一致）；
  // 所有量都是纯函数结果，复用不改任何数值。
  if (!A.__inv) {
    A.__inv = {
      hist: rgbHistogram(photoColorRgba, A.w, A.h, A.mask),
      classHist: colorClassHistogram(A.classes, A.mask),
      aspect: maskAspect(A.mask, A.w, A.h),
    };
  }
  const inv = A.__inv;
  let pos = computePositionMetrics(ma, mb, W, H, ca, cb, scale);
  let aligned = false;
  let cameraTransform = null;
  // 配准分解（诊断字段，全部旁挂：不参与 jointScore / structureSim / structuralGate）：
  //   attempted —— 结构预门禁是否放行到「相机透视 + 视差网格」这一步；
  //   adopted   —— 配准结果是否真的被采纳；
  //   reason    —— 未执行/未采纳的**具体**原因（门限项逐项留档），避免"配准收益"被含糊成一句"没配准"；
  //   iou/gain  —— 若执行：配准后 IoU 与相对 iouPreRegistration 的增量。
  // 为什么必须留 reason：底视 B 组的 IoU 掉分会被误读成"配准没执行"或"配准帮倒忙"，
  // 实际是 chiralMismatch 把整条配准分支短路掉了——三种原因指向完全不同的修法。
  const regGate = {
    iouMin: 0.56, iouMax: 0.97, peripheralMin: 0.44,
    fast: !!fast,
    hasMasks: !!(ca && cb),
    iouPreRegistration,
    peripheralIoU: pos.peripheralIoU,
    chiralMismatch: pos.chiralMismatch,
  };
  let registration = {
    attempted: false, adopted: false, reason: null,
    iou: null, gain: null, hasPoseOrPerspective: null, stage2Used: null, stage2Gain: null, params: null,
    gate: regGate,
  };
  if (fast) registration.reason = 'fast-scan';
  else if (!ca || !cb) registration.reason = 'no-mask-centroid';
  else if (silhouetteIoU < regGate.iouMin) registration.reason = 'iou-below-min';
  else if (silhouetteIoU > regGate.iouMax) registration.reason = 'iou-above-max';
  else if (pos.peripheralIoU < regGate.peripheralMin) registration.reason = 'peripheral-below-min';
  else if (pos.chiralMismatch) registration.reason = 'chiral-mismatch';
  // 结构预门禁：只有未配准的正交投影本身已满足轮廓/外围悬臂/手性对称门禁时，才启用近摄透视与视差深度配准
  // 若配准仅做各向同性缩放抵消 rawScale（无位移/滚转/倾角各向异性，且无有效 Stage 2 视差对齐），则说明外轮廓本已对齐、差异仅在内部孔洞，不予采纳以避免阈值跳变
  if (!fast && ca && cb && silhouetteIoU >= 0.56 && silhouetteIoU <= 0.97 && pos.peripheralIoU >= 0.44 && !pos.chiralMismatch) {
    const reg = registerCameraPerspective(A, B, ma, mb, W, H, ca, cb, rawScale, areaA);
    const regIoU = shiftedIoU(ma, reg.B.mask, W, H, 0, 0);
    const hasPoseOrPerspective = Math.abs(reg.params.dx) > 1
      || Math.abs(reg.params.dy) > 1
      || Math.abs(reg.params.theta) >= 0.005
      || Math.abs(reg.params.kx - reg.params.ky) >= 0.015
      || reg.stage2Gain >= 0.005;
    registration = {
      ...registration,
      attempted: true,
      iou: regIoU,
      gain: regIoU - iouPreRegistration,
      hasPoseOrPerspective,
      stage2Used: reg.stage2Used,
      stage2Gain: reg.stage2Gain,
      params: { dx: reg.params.dx, dy: reg.params.dy, theta: reg.params.theta, kx: reg.params.kx, ky: reg.params.ky },
    };
    if (hasPoseOrPerspective && regIoU > silhouetteIoU) {
      registration.adopted = true;
      registration.reason = 'adopted';
      B = reg.B;
      mb = reg.B.mask;
      cb = ca;
      scale = 1;
      silhouetteIoU = regIoU;
      silhouetteIoURaw = regIoU;
      aligned = true;
      cameraTransform = reg;
      pos = computePositionMetrics(ma, mb, W, H, ca, cb, scale);
    } else {
      registration.reason = hasPoseOrPerspective ? 'not-better-than-pre' : 'no-pose-or-perspective-signal';
    }
  }
  const bboxAspectSim = aspectSim(inv.aspect, maskAspect(B.mask, B.w, B.h));
  const rgbCos = cosineSim(inv.hist, B.hist);
  const classCos = cosineSim(inv.classHist, colorClassHistogram(B.classes, B.mask));
  const colorSim = 0.35 * rgbCos + 0.65 * classCos;
  const gridA = aligned ? { mask: ma, classes: padMask(A.classes, A.w, A.h, W, H), w: W, h: H } : { mask: A.mask, classes: A.classes, w: A.w, h: A.h };
  const colorGridSim = gridStructureSim(gridA, { mask: B.mask, classes: B.classes, w: B.w, h: B.h }, { aligned });
  // 连续统一公式：全局 75% 几何位置度 + 25% 局部色块拓扑（无 IoU 阈值跳变）；显式传入 structureMode='colorGrid' 时用于纯色块带对照
  const structureSim = structureMode === 'colorGrid'
    ? colorGridSim
    : (0.75 * pos.positionSim + 0.25 * colorGridSim);
  // 内部砖缝/纹理梯度相似度：**纯诊断旁挂**，绝不进入 jointScore / structureSim / score。
  // 只在正式打分（!fast）时计算：fast 路径是 azimuth/滚转粗扫（每张照片 ~28 次调用），
  // 在那里算它只会白烧 CPU 而结果全被丢弃。fast 时返回 null，报告里如实体现「未计算」。
  const edge = fast ? { internalEdgeSim: null } : internalEdgeSim(A, B, ma, mb, W, H);
  const metrics = {
    silhouetteIoU, silhouetteIoURaw, bboxAspectSim, colorSim, structureSim,
    positionSim: pos.positionSim, peripheralIoU: pos.peripheralIoU,
    cellOccupancySim: pos.cellOccupancySim, photoSymmetry: pos.photoSymmetry,
    renderSymmetry: pos.renderSymmetry, chiralMismatch: pos.chiralMismatch,
    // 旁挂诊断：逐轴镜像对称度（左右 = x 轴）与「配准前/配准分解」
    symmetryAxes: pos.symmetryAxes ?? null,
    iouUnnormalized,
    iouPreRegistration,
    registration,
    // 旁挂诊断字段（jointScore 的入参 look-up 里没有它，权重公式不受影响）
    internalEdgeSim: edge.internalEdgeSim,
  };
  const score = 0.5 * silhouetteIoU + 0.2 * bboxAspectSim + 0.3 * colorSim;
  return {
    A, B, W, H, ca, cb, scale: aligned ? 1 : rawScale, rawScale, cameraTransform, ...metrics,
    edgeDensityA: edge.edgeDensityA ?? null, edgeDensityB: edge.edgeDensityB ?? null, edgeCells: edge.edgeCells ?? 0,
    score, jointScore: jointScore(metrics),
  };
}

/** 把一张渲染图预处理成打分需要的四件东西：掩膜、直方图、色类图、RGBA。
 *  单独抽出来是因为一次渲染要按 4 个滚转角打分——旧实现每个角度都重新解码一次 PNG，
 *  同一张图白解 4 遍，是 diff 慢的主因之一。现在解码一次，**旋转在内存里做**（见 rotatePrepared）。 */
export async function prepareRender(renderBuf, { height = MASK_HEIGHT } = {}) {
  const B = await extractRenderMask(renderBuf, { height });
  return {
    mask: B.mask, rgba: B.rgba, w: B.w, h: B.h,
    maskConfidence: B.maskConfidence, degraded: B.degraded,
    hist: rgbHistogram(B.rgba, B.w, B.h, B.mask),
    classes: colorClassImage(B.rgba, B.w * B.h),
  };
}

/** 预处理结果的 90° 整数倍旋转（顺时针），等价于相机绕视线滚转。
 *  只在内存里搬运像素，不重解码 PNG。宽高互换。
 *
 *  hist 与 classes 都不重算，直接从基准搬运（性能关键路径）：
 *   - rgbHistogram 统计的是**掩膜内像素的多重集** → 旋转不改多重集，数值逐位相同；
 *   - colorClassImage(rgba, n) 是**逐像素纯函数**（rgbaToLab + labColorClass），
 *     所以「先旋转再算色类」与「先算色类再旋转」逐位等价；
 *   - classes 与 mask 必须用同一套逆映射索引，否则色类会与掩膜错位。
 *  旧实现对每个滚转角重算这两项，实测 1.84s/次 × 4 次，纯冗余。 */
export function rotatePrepared(P, deg) {
  const k = ((Math.round(deg / 90) % 4) + 4) % 4;
  if (k === 0) return P;
  const { w, h, rgba, mask, classes } = P;
  const [nw, nh] = k % 2 ? [h, w] : [w, h];
  const nrgba = new Uint8Array(nw * nh * 4), nmask = new Uint8Array(nw * nh);
  const nclasses = classes ? new Uint8Array(nw * nh) : null;
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
    // 逆映射：目标 (x,y) 来自原图的哪个像素
    let sx, sy;
    if (k === 1) { sx = y; sy = h - 1 - x; }          // 90° 顺时针
    else if (k === 2) { sx = w - 1 - x; sy = h - 1 - y; } // 180°
    else { sx = w - 1 - y; sy = x; }                    // 270°
    const si = sy * w + sx, di = y * nw + x;
    nrgba[di * 4] = rgba[si * 4]; nrgba[di * 4 + 1] = rgba[si * 4 + 1];
    nrgba[di * 4 + 2] = rgba[si * 4 + 2]; nrgba[di * 4 + 3] = rgba[si * 4 + 3];
    nmask[di] = mask[si];
    if (nclasses) nclasses[di] = classes[si];
  }
  const out = {
    mask: nmask, rgba: nrgba, w: nw, h: nh, maskConfidence: P.maskConfidence, degraded: P.degraded,
    // 直方图旋转不变：直接复用基准（Float64Array 不共享可变状态，pairWith 只读）
    hist: P.hist ?? rgbHistogram(nrgba, nw, nh, nmask),
  };
  // 基准若没带 classes（例如直接把 extractPhotoMask 的返回值丢进来），仍需按新像素补算
  out.classes = nclasses || colorClassImage(nrgba, nw * nh);
  return out;
}

/** 照片掩膜提取的记忆化：同一张照片（内容哈希）+ 同一 height/subject/kind 只抽一次。
 *
 *  为什么安全：未指定外部掩膜时，输入只有照片字节、工作高度和主体框；
 *  此缓存支路不依赖外部文件或随机数。外部掩膜支路每次重验字节绑定并绕过缓存。同一组输入必然得到
 *  逐位相同的掩膜，所以复用对分数没有任何影响。
 *  为什么必要：diagnoseConversion 对每张照片在 calibratePoses 里按方位角扫描反复调用
 *  scorePair，每张照片要重抽 3~4 次同一掩膜；实测单次 extractPhotoMask 约 0.4~1.0 s
 *  （683×512 的 Lab 换算 + 多容差洪泛），这是 diagnose 里最大的 CPU 项。
 *
 *  缓存键包含照片**字节内容**哈希，不用文件名——同名不同内容、不同路径同内容都能正确处理。
 *  容量上限 32 条（照片掩膜约 0.7 MB/张，32 张 ≈ 22 MB），按插入序淘汰（FIFO）。
 *  缓存里存的是**冻结副本**的浅拷贝：mask/classes 数组本身不与调用方共享，
 *  避免调用方原地改写（如 rotatePrepared 之外的误用）污染后续命中。 */
const PHOTO_MASK_CACHE = new Map();
const PHOTO_MASK_CACHE_MAX = 32;
const photoMaskCache = {
  hits: 0, misses: 0,
  stats() { return { hits: this.hits, misses: this.misses, size: PHOTO_MASK_CACHE.size, max: PHOTO_MASK_CACHE_MAX }; },
  clear() { PHOTO_MASK_CACHE.clear(); this.hits = 0; this.misses = 0; },
};

async function photoMaskCached(photoBuf, { height = MASK_HEIGHT, kind, subject = null, foregroundMask = null, dir = null, elevation = null, whiteRescue = false, symmetricRescue = false, minWhiteL = null, maxWhiteChroma = null } = {}) {
  // 外部文件每次重验字节绑定，不能因照片缓存命中而忽略被替换的掩膜。
  if (foregroundMask != null) {
    if (kind === 'manual') throw new Error('说明书页不能混用外部实拍掩膜');
    return extractPhotoMask(photoBuf, { height, subject, foregroundMask, dir, elevation });
  }
  const h = crypto.createHash('sha1').update(photoBuf).digest('hex');
  // 缓存键必须覆盖**所有影响掩膜内容的输入**：实现版本、机位（平视/俯仰分支）、
  // 白底救援开关与其阈值、对称救援。漏任何一项，同一张图在不同选项下就会互相污染
  // —— 第六轮的 elevation 与 whiteRescue 都属于这一类。
  const key = [
    h, height, kind === 'manual' ? 'manual' : 'photo',
    subject ? JSON.stringify(subject) : '-',
    `el:${elevation == null ? '-' : elevation}`,
    `v:${MASK_IMPL_VERSION}`,
    `wr:${whiteRescue ? 1 : 0}${symmetricRescue ? 1 : 0}`,
    `wl:${minWhiteL == null ? '-' : minWhiteL}`,
    `wc:${maxWhiteChroma == null ? '-' : maxWhiteChroma}`,
  ].join('|');
  const hit = PHOTO_MASK_CACHE.get(key);
  if (hit) { photoMaskCache.hits++; return hit; }
  photoMaskCache.misses++;
  const A = kind === 'manual'
    ? await extractManualMask(photoBuf, { height })
    : await extractPhotoMask(photoBuf, { height, subject, elevation, whiteRescue, symmetricRescue, minWhiteL, maxWhiteChroma });
  if (PHOTO_MASK_CACHE.size >= PHOTO_MASK_CACHE_MAX) {
    PHOTO_MASK_CACHE.delete(PHOTO_MASK_CACHE.keys().next().value);   // FIFO 淘汰
  }
  PHOTO_MASK_CACHE.set(key, A);
  return A;
}

/** 照片掩膜缓存的诊断视图（供工具/测试观察命中率，不影响打分）。 */
export function getPhotoMaskCacheStats() { return photoMaskCache.stats(); }
export function clearPhotoMaskCache() { photoMaskCache.clear(); }

/** 带缓存的照片掩膜提取（供上游 diagnoseConversion 等复用同一份掩膜）。
 *  语义与 `extractPhotoMask(buf, { height, subject })` 完全一致，只是同输入不重算。 */
export async function extractPhotoMaskCached(photoBuf, opts = {}) {
  return photoMaskCached(photoBuf, {
    height: opts.height ?? MASK_HEIGHT,
    subject: opts.subject ?? null,
    foregroundMask: opts.foregroundMask ?? null,
    dir: opts.dir ?? null,
    elevation: opts.elevation ?? null,
    whiteRescue: !!opts.whiteRescue,
    symmetricRescue: !!opts.symmetricRescue,
    minWhiteL: opts.minWhiteL ?? null,
    maxWhiteChroma: opts.maxWhiteChroma ?? null,
  });
}

/** 照片（或说明书页）vs 渲染打分：等比缩放到同高 512px，掩膜质心对齐 + 面积比尺度归一后算 IoU/长宽比/颜色/色块结构相似度。
 *  opts.kind === 'manual' 时照片掩膜走近白背景的 extractManualMask（说明书页通道）。
 *  照片掩膜走内容哈希缓存：同一张照片反复打分（方位角扫描）不重复抽掩膜。 */
export async function scorePair(photoBuf, renderBuf, { height = MASK_HEIGHT, kind, subject, foregroundMask = null, dir = null, roll = 0, fast = false, structureMode = null, elevation = null, whiteRescue = false, symmetricRescue = false, minWhiteL = null, maxWhiteChroma = null, whiteBalance = null } = {}) {
  const A0 = await photoMaskCached(photoBuf, { height, kind, subject, foregroundMask, dir, elevation, whiteRescue, symmetricRescue, minWhiteL, maxWhiteChroma });
  const A = whiteBalance !== null ? { ...A0, whiteBalance } : A0;
  const base = await prepareRender(renderBuf, { height });
  const prepared = roll ? rotatePrepared(base, roll) : base;
  const m = await pairWith(A, null, { height, prepared, fast, structureMode });
  const {
    silhouetteIoU, silhouetteIoURaw, bboxAspectSim, colorSim, structureSim,
    positionSim, peripheralIoU, cellOccupancySim, photoSymmetry, renderSymmetry, chiralMismatch,
    score, jointScore, scale, internalEdgeSim: edgeSim,
    iouUnnormalized, iouPreRegistration, registration, symmetryAxes,
  } = m;
  return {
    silhouetteIoU, silhouetteIoURaw, scale, bboxAspectSim, colorSim, structureSim,
    positionSim, peripheralIoU, cellOccupancySim, photoSymmetry, renderSymmetry, chiralMismatch,
    // 旁挂诊断：配准前 IoU / 配准分解 / 逐轴对称度
    iouUnnormalized, iouPreRegistration, registration, symmetryAxes: symmetryAxes ?? null,
    // 砖缝/纹理梯度相似度：纯诊断旁挂（fast=true 时为 null）
    internalEdgeSim: edgeSim ?? null,
    score, jointScore,
  };
}

// ------------------------------------------------------------------ 三联图与批量对账
async function pngFromRaw(data, w, h, channels) {
  const sharp = await loadSharp();
  return sharp(data.buffer ? Buffer.from(data.buffer, data.byteOffset, data.length) : Buffer.from(data), { raw: { width: w, height: h, channels } }).png().toBuffer();
}

const WORLD_AXES = [
  { idx: 0, axis: 'x', unit: 'stud' },
  { idx: 1, axis: 'y', unit: 'plate' },
  { idx: 2, axis: 'z', unit: 'stud' },
];

/** 像素包围盒 IoU（闭区间坐标，与 maskBBox 口径一致） */
export function computeBBoxIoU(a, b) {
  if (!a || !b) return 0;
  const areaA = Math.max(0, a.maxX - a.minX + 1) * Math.max(0, a.maxY - a.minY + 1);
  const areaB = Math.max(0, b.maxX - b.minX + 1) * Math.max(0, b.maxY - b.minY + 1);
  if (!areaA || !areaB) return 0;
  const ix0 = Math.max(a.minX, b.minX);
  const iy0 = Math.max(a.minY, b.minY);
  const ix1 = Math.min(a.maxX, b.maxX);
  const iy1 = Math.min(a.maxY, b.maxY);
  if (ix1 < ix0 || iy1 < iy0) return 0;
  const inter = (ix1 - ix0 + 1) * (iy1 - iy0 + 1);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

/** 将 Render 面板（dispB）像素坐标 (rx, ry) 映射到 Diff 面板（W × H）像素坐标 */
export function mapRenderPointToDiff(rx, ry, pair, dispB = null) {
  if (!pair) return [rx, ry];
  const { ca, cb, scale, cameraTransform } = pair;
  if (cameraTransform) {
    const srcB = dispB || cameraTransform.origB || pair.B;
    const cbOrig = cameraTransform.origCb || (srcB?.mask ? maskCentroid(srcB.mask, srcB.w, srcB.h) : null);
    if (ca && cbOrig) {
      const sx = (pair.rawScale ?? 1) * (cameraTransform.params?.kx ?? 1);
      const sy = (pair.rawScale ?? 1) * (cameraTransform.params?.ky ?? 1);
      const theta = cameraTransform.params?.theta ?? 0;
      const c = Math.cos(theta);
      const s = Math.sin(theta);
      const u = (rx - cbOrig.x) * sx;
      const v = (ry - cbOrig.y) * sy;
      const dx = u * c - v * s;
      const dy = u * s + v * c;
      return [
        ca.x + (cameraTransform.params?.dx ?? 0) + dx,
        ca.y + (cameraTransform.params?.dy ?? 0) + dy,
      ];
    }
  }
  if (ca && cb && scale) {
    return [ca.x + (rx - cb.x) * scale, ca.y + (ry - cb.y) * scale];
  }
  return [rx, ry];
}

/** 根据相机平面基向量 u（屏幕右）与 v（屏幕上）解析主导世界坐标轴与方向 */
export function resolveOrthoAxes(u, v) {
  let hIdx = 0;
  for (let i = 1; i < 3; i++) {
    if (Math.abs(u[i]) > Math.abs(u[hIdx])) hIdx = i;
  }
  let vIdx = hIdx === 0 ? 1 : 0;
  for (let i = 0; i < 3; i++) {
    if (i === hIdx) continue;
    if (Math.abs(v[i]) > Math.abs(v[vIdx])) vIdx = i;
  }
  const hSign = u[hIdx] >= 0 ? 1 : -1;
  const vSign = v[vIdx] >= 0 ? 1 : -1;
  const hMeta = WORLD_AXES[hIdx];
  const vMeta = WORLD_AXES[vIdx];
  return {
    horizontal: {
      axis: hMeta.axis,
      sign: hSign,
      unit: hMeta.unit,
      alignment: +Math.abs(u[hIdx]).toFixed(4),
      label: `${hSign > 0 ? '+' : '-'}${hMeta.axis.toUpperCase()} (${hMeta.unit})`,
    },
    vertical: {
      axis: vMeta.axis,
      sign: vSign,
      unit: vMeta.unit,
      alignment: +Math.abs(v[vIdx]).toFixed(4),
      label: `${vSign > 0 ? '+' : '-'}${vMeta.axis.toUpperCase()} (${vMeta.unit})`,
    },
  };
}

/**
 * 纯坐标映射辅助函数：计算正交渲染视角下的整数 Stud / Plate 刻度线与轴向信息。
 * 支持 (opts) 或 (projection, opts) 两种传参方式，便于单测直接校验任意 (az, el, roll) 的映射精度。
 */
export function computeTriptychGridTicks(input = {}, extraOpts = {}) {
  const opts = (input && typeof input.project === 'function' && input.bounds)
    ? { ...extraOpts, projection: input }
    : { ...input, ...extraOpts };
  const {
    model = null,
    catalog = null,
    az = 0,
    el = 0,
    roll = 0,
    w = 512,
    h = 512,
    pad = 0.08,
    step = 1,
    labelEvery = 4,
    xRange = null,
    yRange = null,
    zRange = null,
    projection = null,
  } = opts;

  const proj = projection || (model && catalog
    ? computeModelOrthoProjection(model, catalog, { az, el, roll, w, h, pad })
    : null);
  if (!proj || !proj.bounds || !proj.u || !proj.v || typeof proj.project !== 'function') return null;

  const { horizontal, vertical } = resolveOrthoAxes(proj.u, proj.v);
  const rangeFor = (axis) => {
    if (axis === 'x') return xRange || [proj.bounds.minX, proj.bounds.maxX];
    if (axis === 'y') return yRange || [proj.bounds.minYPlates, proj.bounds.maxYPlates];
    return zRange || [proj.bounds.minZ, proj.bounds.maxZ];
  };

  const safeStep = Math.max(1, Math.round(step));
  const safeEvery = Math.max(1, Math.round(labelEvery));
  const [cx, cy, cz] = proj.center;

  const buildTicks = (info, [rMin, rMax], isHorizontal) => {
    const lo = Math.floor(Math.min(rMin, rMax));
    const hi = Math.ceil(Math.max(rMin, rMax));
    const ticks = [];
    for (let k = lo; k <= hi; k += safeStep) {
      const wx = info.axis === 'x' ? k : cx;
      const wy = info.axis === 'y' ? k * PLATE : cy;
      const wz = info.axis === 'z' ? k : cz;
      const [px, py] = proj.project(wx, wy, wz);
      const val = isHorizontal ? px : py;
      const limit = isHorizontal ? proj.w : proj.h;
      if (val < -2 || val > limit + 2) continue;
      const major = ((k % safeEvery) + safeEvery) % safeEvery === 0;
      const signed = (info.axis === 'x' || info.axis === 'z') && k > 0 ? `+${k}` : `${k}`;
      ticks.push({
        axis: info.axis,
        unit: info.unit,
        coord: k,
        px: +px.toFixed(2),
        py: +py.toFixed(2),
        major,
        label: `${info.axis}=${signed}`,
      });
    }
    if (ticks.length && !ticks.some((t) => t.major)) {
      ticks[0].major = true;
      if (ticks.length > 1) ticks[ticks.length - 1].major = true;
    }
    return ticks;
  };

  return {
    w: proj.w,
    h: proj.h,
    az: proj.az,
    el: proj.el,
    roll: proj.roll,
    horizontal,
    vertical,
    hTicks: buildTicks(horizontal, rangeFor(horizontal.axis), true),
    vTicks: buildTicks(vertical, rangeFor(vertical.axis), false),
    bounds: proj.bounds,
    projectedBBox: proj.projectedBBox,
    projection: proj,
  };
}

/** 从投影结果中选择外围/多余零件 ID 标注，并执行简单的二维包围盒去重避碰 */
export function selectPeripheralPartLabels(proj, opts = {}) {
  if (!proj || !proj.partBounds || !proj.partBounds.length) return [];
  const {
    w = proj.w,
    h = proj.h,
    maxLabels = 12,
    attribution = null,
    excessParts = null,
    fontSize = Math.max(9, Math.min(13, Math.round(h / 46))),
  } = opts;
  const excessMap = new Map();
  const excessList = excessParts || attribution?.excessParts || [];
  for (const e of excessList) {
    if (e?.part) excessMap.set(String(e.part), e.count || 1);
  }
  const [cx2d, cy2d] = proj.project(...proj.center);
  const candidates = [];
  for (const pb of proj.partBounds) {
    const mx = (pb.minX + pb.maxX) * 0.5;
    const my = (pb.minY + pb.maxY) * 0.5;
    const mz = (pb.minZ + pb.maxZ) * 0.5;
    const [px, py, depth] = proj.project(mx, my, mz);
    if (px < 0 || px > w || py < 0 || py > h) continue;
    const radial = Math.hypot(px - cx2d, py - cy2d);
    const excess = excessMap.get(String(pb.id)) || 0;
    const text = pb.part && String(pb.id) !== String(pb.part) ? `${pb.id}:${pb.part}` : String(pb.id);
    candidates.push({
      id: pb.id,
      part: pb.part,
      text,
      px: +px.toFixed(2),
      py: +py.toFixed(2),
      depth,
      radial,
      excess,
      priority: excess * 10000 + radial * 10 + depth,
    });
  }
  candidates.sort((a, b) => b.priority - a.priority);

  const marginLeft = 38;
  const marginRight = 8;
  const marginTop = 26;
  const marginBottom = 22;
  const placed = [];
  const selected = [];
  const charW = fontSize * 0.62;
  const boxH = fontSize + 4;
  for (const c of candidates) {
    if (selected.length >= maxLabels) break;
    const boxW = Math.ceil(c.text.length * charW + 8);
    const bx0 = Math.max(marginLeft, Math.min(w - marginRight - boxW, Math.round(c.px - boxW * 0.5)));
    const by0 = Math.max(marginTop, Math.min(h - marginBottom - boxH, Math.round(c.py - boxH - 4)));
    const bx1 = bx0 + boxW;
    const by1 = by0 + boxH;
    const overlaps = placed.some((p) => !(bx1 + 3 < p.bx0 || bx0 - 3 > p.bx1 || by1 + 2 < p.by0 || by0 - 2 > p.by1));
    if (overlaps) continue;
    placed.push({ bx0, by0, bx1, by1 });
    selected.push({ ...c, box: { x: bx0, y: by0, w: boxW, h: boxH } });
  }
  return selected;
}

function clipInfiniteLineToRect(p0, p1, w, h) {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  if (Math.hypot(dx, dy) < 1e-6) return null;
  let sMin = -1e4;
  let sMax = 1e4;
  if (Math.abs(dx) > 1e-9) {
    const s0 = (0 - p0[0]) / dx;
    const s1 = (w - p0[0]) / dx;
    sMin = Math.max(sMin, Math.min(s0, s1));
    sMax = Math.min(sMax, Math.max(s0, s1));
  } else if (p0[0] < 0 || p0[0] > w) {
    return null;
  }
  if (Math.abs(dy) > 1e-9) {
    const s0 = (0 - p0[1]) / dy;
    const s1 = (h - p0[1]) / dy;
    sMin = Math.max(sMin, Math.min(s0, s1));
    sMax = Math.min(sMax, Math.max(s0, s1));
  } else if (p0[1] < 0 || p0[1] > h) {
    return null;
  }
  if (sMin > sMax) return null;
  return [
    p0[0] + sMin * dx,
    p0[1] + sMin * dy,
    p0[0] + sMax * dx,
    p0[1] + sMax * dy,
  ];
}

async function renderRulerOverlayPng(panelW, panelH, renderW, renderH, ticksData, partLabels, mapPoint, opts = {}) {
  const { createCanvas } = await import('@napi-rs/canvas');
  const canvas = createCanvas(panelW, panelH);
  const ctx = canvas.getContext('2d');
  const fontSize = Math.max(9, Math.min(13, Math.round(panelH / 48)));
  const tickFont = `600 ${fontSize}px sans-serif`;
  ctx.font = tickFont;
  ctx.textBaseline = 'middle';

  const drawPill = (text, x, y, borderStroke, textColor = '#f8fafc') => {
    ctx.font = tickFont;
    const tw = Math.ceil(ctx.measureText(text).width);
    const pw = tw + 6;
    const ph = fontSize + 4;
    const px = Math.max(2, Math.min(panelW - pw - 2, Math.round(x)));
    const py = Math.max(2, Math.min(panelH - ph - 2, Math.round(y)));
    ctx.fillStyle = 'rgba(14, 16, 20, 0.78)';
    ctx.fillRect(px, py, pw, ph);
    if (borderStroke) {
      ctx.strokeStyle = borderStroke;
      ctx.lineWidth = 1;
      ctx.strokeRect(px + 0.5, py + 0.5, pw - 1, ph - 1);
    }
    ctx.fillStyle = textColor;
    ctx.fillText(text, px + 3, py + ph * 0.5);
    return { x: px, y: py, w: pw, h: ph };
  };

  const hSpacing = ticksData.hTicks.length >= 2
    ? (() => {
        const a = mapPoint(ticksData.hTicks[0].px, 0);
        const b = mapPoint(ticksData.hTicks[1].px, 0);
        return Math.hypot(b[0] - a[0], b[1] - a[1]);
      })()
    : 20;
  const vSpacing = ticksData.vTicks.length >= 2
    ? (() => {
        const a = mapPoint(0, ticksData.vTicks[0].py);
        const b = mapPoint(0, ticksData.vTicks[1].py);
        return Math.hypot(b[0] - a[0], b[1] - a[1]);
      })()
    : 20;

  const hLabelBoxes = [];
  for (const t of ticksData.hTicks) {
    const seg = clipInfiniteLineToRect(mapPoint(t.px, 0), mapPoint(t.px, renderH), panelW, panelH);
    if (!seg) continue;
    const [x0, y0, x1, y1] = seg;
    if (t.major || hSpacing >= 6) {
      ctx.strokeStyle = t.major ? 'rgba(110, 220, 255, 0.25)' : 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
    // 底部与顶部边界刻度短线（仅当线段确实落到上下边界时绘制）
    const bx = y1 >= y0 ? x1 : x0;
    const by = y1 >= y0 ? y1 : y0;
    const tx = y1 >= y0 ? x0 : x1;
    const ty = y1 >= y0 ? y0 : y1;
    const atBottom = Math.abs(by - panelH) <= 1.5;
    const atTop = Math.abs(ty) <= 1.5;
    ctx.strokeStyle = t.major ? 'rgba(110, 220, 255, 0.75)' : 'rgba(220, 235, 255, 0.35)';
    ctx.lineWidth = t.major ? 1.5 : 1;
    ctx.beginPath();
    if (atBottom) {
      ctx.moveTo(bx, panelH);
      ctx.lineTo(bx, panelH - (t.major ? 7 : 4));
    }
    if (atTop) {
      ctx.moveTo(tx, 0);
      ctx.lineTo(tx, t.major ? 7 : 4);
    }
    ctx.stroke();

    if (t.major && atBottom) {
      const tw = Math.ceil(ctx.measureText(t.label).width) + 6;
      const lx = Math.max(36, Math.min(panelW - tw - 4, Math.round(bx - tw * 0.5)));
      const overlaps = hLabelBoxes.some((b) => !(lx + tw + 4 < b.x || lx - 4 > b.x + b.w));
      if (!overlaps) {
        hLabelBoxes.push(drawPill(t.label, lx, panelH - fontSize - 11, 'rgba(110, 220, 255, 0.45)', '#e0f7ff'));
      }
    }
  }

  const vLabelBoxes = [];
  for (const t of ticksData.vTicks) {
    const seg = clipInfiniteLineToRect(mapPoint(0, t.py), mapPoint(renderW, t.py), panelW, panelH);
    if (!seg) continue;
    const [x0, y0, x1, y1] = seg;
    if (t.major || vSpacing >= 6) {
      ctx.strokeStyle = t.major ? 'rgba(255, 210, 110, 0.25)' : 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
    // 左侧与右侧边界刻度短线（仅当线段确实落到左右边界时绘制）
    const lx = x0 <= x1 ? x0 : x1;
    const ly = x0 <= x1 ? y0 : y1;
    const rx = x0 <= x1 ? x1 : x0;
    const ry = x0 <= x1 ? y1 : y0;
    const atLeft = Math.abs(lx) <= 1.5;
    const atRight = Math.abs(rx - panelW) <= 1.5;
    ctx.strokeStyle = t.major ? 'rgba(255, 210, 110, 0.75)' : 'rgba(255, 240, 200, 0.35)';
    ctx.lineWidth = t.major ? 1.5 : 1;
    ctx.beginPath();
    if (atLeft) {
      ctx.moveTo(0, ly);
      ctx.lineTo(t.major ? 7 : 4, ly);
    }
    if (atRight) {
      ctx.moveTo(panelW, ry);
      ctx.lineTo(panelW - (t.major ? 7 : 4), ry);
    }
    ctx.stroke();

    if (t.major && atLeft) {
      const lh = fontSize + 4;
      const lyBox = Math.round(ly - lh * 0.5);
      if (lyBox >= 24 && lyBox + lh <= panelH - 24) {
        const overlaps = vLabelBoxes.some((b) => !(lyBox + lh + 2 < b.y || lyBox - 2 > b.y + b.h));
        if (!overlaps) {
          vLabelBoxes.push(drawPill(t.label, 8, lyBox, 'rgba(255, 210, 110, 0.45)', '#fff3d6'));
        }
      }
    }
  }

  // 左上角轴向角标
  const posePrefix = (opts.az != null || opts.el != null)
    ? `az=${Math.round(ticksData.az ?? 0)} el=${Math.round(ticksData.el ?? 0)} | `
    : '';
  const badgeText = `${posePrefix}H:${ticksData.horizontal.label} V:${ticksData.vertical.label}`;
  drawPill(badgeText, 6, 6, 'rgba(255, 255, 255, 0.25)', '#e5e7eb');

  // 外围 / 多余零件 ID 标注（独立去重避碰）
  if (partLabels && partLabels.length) {
    const placedPartBoxes = [];
    for (const c of partLabels) {
      const [ax, ay] = mapPoint(c.px, c.py);
      if (ax < 2 || ax > panelW - 2 || ay < 2 || ay > panelH - 2) continue;
      ctx.font = tickFont;
      const pw = Math.ceil(ctx.measureText(c.text).width) + 8;
      const ph = fontSize + 4;
      const bx = Math.max(38, Math.min(panelW - pw - 6, Math.round(ax - pw * 0.5)));
      const by = Math.max(26, Math.min(panelH - ph - 24, Math.round(ay - ph - 5)));
      const overlaps = placedPartBoxes.some((b) => !(bx + pw + 3 < b.x || bx - 3 > b.x + b.w || by + ph + 2 < b.y || by - 2 > b.y + b.h));
      if (overlaps) continue;

      ctx.strokeStyle = c.excess > 0 ? 'rgba(255, 110, 90, 0.85)' : 'rgba(110, 220, 255, 0.75)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx + pw * 0.5, by + ph);
      ctx.stroke();

      ctx.fillStyle = c.excess > 0 ? '#ff6e5a' : '#6edcff';
      ctx.beginPath();
      ctx.arc(ax, ay, 2.5, 0, Math.PI * 2);
      ctx.fill();

      const border = c.excess > 0 ? 'rgba(255, 110, 90, 0.9)' : 'rgba(110, 220, 255, 0.75)';
      const txtCol = c.excess > 0 ? '#ffd8d2' : '#e0f7ff';
      placedPartBoxes.push(drawPill(c.text, bx, by, border, txtCol));
    }
  }

  return canvas.toBuffer('image/png');
}

/** 三联图：实拍 | 渲染 | 掩膜差异（都前景=浅灰、仅实拍=红、仅渲染=蓝、都背景=黑；渲染掩膜按质心对齐+面积比缩放）。
 *  可选第三参数传入投影/标尺元数据（opts.gridMeta / opts.ruler / opts.model+catalog）：
 *  在渲染栏与差异栏叠印 Stud/Plate 坐标尺与外围零件 ID；不传则保持纯三联图 100% 向后兼容。 */
export async function writeTriptych(outFile, pair, opts = {}) {
  const sharp = await loadSharp();
  const { A, B, W, H, ca, cb, scale, cameraTransform } = pair;
  const dispB = cameraTransform && cameraTransform.origB ? cameraTransform.origB : B;
  const ma = padMask(A.mask, A.w, A.h, W, H), mb = padMask(B.mask, B.w, B.h, W, H);
  const diff = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const a = ma[y * W + x];
    let b = 0;
    if (ca && cb) {
      const qx = Math.round(cb.x + (x - ca.x) / scale), qy = Math.round(cb.y + (y - ca.y) / scale);
      if (qx >= 0 && qx < W && qy >= 0 && qy < H) b = mb[qy * W + qx];
    }
    const o = (y * W + x) * 3;
    if (a && b) { diff[o] = 236; diff[o + 1] = 236; diff[o + 2] = 236; }
    else if (a) { diff[o] = 228; diff[o + 1] = 60; diff[o + 2] = 48; }
    else if (b) { diff[o] = 60; diff[o + 1] = 120; diff[o + 2] = 228; }
  }

  const gap = 4;
  const composites = [
    { input: await pngFromRaw(A.rgba, A.w, A.h, 4), left: 0, top: 0 },
    { input: await pngFromRaw(dispB.rgba, dispB.w, dispB.h, 4), left: A.w + gap, top: 0 },
    { input: await pngFromRaw(diff, W, H, 3), left: A.w + dispB.w + gap * 2, top: 0 },
  ];

  // 解析可选标尺/投影元数据（opts.ruler === false 显式关闭）
  let rulerResult = { drawn: false };
  const rawMeta = opts && opts.ruler !== false
    ? (opts.gridMeta || (opts.ruler && typeof opts.ruler === 'object' ? { ...opts, ...opts.ruler } : (opts.model ? opts : null)))
    : null;

  if (rawMeta) {
    let ticksData = null;
    if (rawMeta.hTicks && rawMeta.vTicks && rawMeta.horizontal && rawMeta.vertical) {
      ticksData = rawMeta;
    } else if ((rawMeta.model && rawMeta.catalog) || rawMeta.projection) {
      ticksData = computeTriptychGridTicks({
        ...rawMeta,
        w: dispB.w,
        h: dispB.h,
      });
    }

    if (ticksData) {
      const skipAlign = Boolean(rawMeta.skipAlignmentCheck || opts.skipAlignmentCheck);
      const minBboxIoU = rawMeta.minBboxIoU ?? opts.minBboxIoU ?? 0.85;
      const renderBBox = dispB.mask ? maskBBox(dispB.mask, dispB.w, dispB.h) : null;
      const cpuBBox = ticksData.projectedBBox || null;
      const bboxIoU = (renderBBox && cpuBBox) ? computeBBoxIoU(cpuBBox, renderBBox) : null;

      if (!skipAlign && bboxIoU != null && bboxIoU < minBboxIoU) {
        rulerResult = {
          drawn: false,
          rulerSkipped: 'transform-mismatch',
          bboxIoU: +bboxIoU.toFixed(4),
          cpuBBox,
          renderBBox,
        };
      } else {
        const drawParts = rawMeta.drawParts !== false;
        const partLabels = (drawParts && rawMeta.partLabels)
          ? rawMeta.partLabels
          : (drawParts && ticksData.projection
            ? selectPeripheralPartLabels(ticksData.projection, {
                w: dispB.w,
                h: dispB.h,
                maxLabels: rawMeta.maxPartLabels ?? opts.maxPartLabels ?? 12,
                attribution: rawMeta.attribution || opts.attribution || null,
                excessParts: rawMeta.excessParts || opts.excessParts || null,
              })
            : []);

        const renderOverlay = await renderRulerOverlayPng(
          dispB.w,
          dispB.h,
          dispB.w,
          dispB.h,
          ticksData,
          partLabels,
          (rx, ry) => [rx, ry],
          { az: rawMeta.az ?? ticksData.az, el: rawMeta.el ?? ticksData.el },
        );
        const diffOverlay = await renderRulerOverlayPng(
          W,
          H,
          dispB.w,
          dispB.h,
          ticksData,
          partLabels,
          (rx, ry) => mapRenderPointToDiff(rx, ry, pair, dispB),
          { az: rawMeta.az ?? ticksData.az, el: rawMeta.el ?? ticksData.el },
        );

        composites.push(
          { input: renderOverlay, left: A.w + gap, top: 0 },
          { input: diffOverlay, left: A.w + dispB.w + gap * 2, top: 0 },
        );
        rulerResult = {
          drawn: true,
          horizontal: ticksData.horizontal,
          vertical: ticksData.vertical,
          hTicks: ticksData.hTicks.length,
          vTicks: ticksData.vTicks.length,
          partLabels: partLabels.length,
          ...(bboxIoU != null ? { bboxIoU: +bboxIoU.toFixed(4) } : {}),
        };
      }
    }
  }

  await sharp({
    create: { width: A.w + dispB.w + W + gap * 2, height: H, channels: 3, background: { r: 24, g: 24, b: 26 } },
  }).composite(composites).png().toFile(outFile);

  return rulerResult;
}

const mean = (list, get) => (list.length ? list.reduce((a, r) => a + get(r), 0) / list.length : 0);

/** 渲染图旋转 90° 整数倍：等价于把相机绕视线轴滚转同角度（实拍中模型躺倒/倒立即此情形），
 *  无损且零渲染成本，用于照片与直立渲染的姿态对齐择优。 */
async function sharpRotate(buf, deg) {
  const sharp = await loadSharp();
  return sharp(buf).rotate(deg).png().toBuffer();
}

/** 旋转由 __bkIdShot 产出的 uint16 ID 缓冲区（90° 整数倍顺时针） */
export function rotateIdMap(idMap, w, h, deg) {
  const k = ((Math.round(deg / 90) % 4) + 4) % 4;
  if (k === 0) return { idMap, w, h };
  const [nw, nh] = k % 2 ? [h, w] : [w, h];
  const out = new Uint16Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      let sx, sy;
      if (k === 1) { sx = y; sy = h - 1 - x; }
      else if (k === 2) { sx = w - 1 - x; sy = h - 1 - y; }
      else { sx = w - 1 - y; sy = x; }
      out[y * nw + x] = idMap[sy * w + sx];
    }
  }
  return { idMap: out, w: nw, h: nh };
}

/**
 * 掩膜交接指纹：在「这张二值掩膜正要交给评分函数」的那一刻取内容哈希。
 *
 * 为什么必须在这里取：`pairWith` 内部可能在配准后替换 B 掩膜（`reg.B.mask`），
 * 那时候再取哈希记下的已经不是"实际交接的那张"。哈希覆盖尺寸与滚转角，
 * 因此「同一格换了角度」与「同一角度换了模型」两种对照都能靠它自证。
 */
export function computeMaskDigest(prepared, { roll = null } = {}) {
  if (!prepared || !prepared.mask) return null;
  let fg = 0;
  for (let i = 0; i < prepared.mask.length; i++) if (prepared.mask[i]) fg++;
  const h = crypto.createHash('sha1');
  h.update(`w${prepared.w}x${prepared.h}|roll:${roll == null ? '-' : roll}|`);
  h.update(Buffer.from(prepared.mask));
  return { sha1: h.digest('hex'), w: prepared.w, h: prepared.h, foregroundPixels: fg, roll };
}

/** 掩膜四向极值点（像素坐标）：左/右/上/下最外侧前景像素。用于核对 90°/270° 是否真的对调了首尾。 */
export function maskExtremes(prepared) {
  if (!prepared || !prepared.mask) return null;
  const { mask, w, h } = prepared;
  let left = null, right = null, top = null, bottom = null;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (!left || x < left.x) left = { x, y };
      if (!right || x > right.x) right = { x, y };
      if (!top || y < top.y) top = { x, y };
      if (!bottom || y > bottom.y) bottom = { x, y };
    }
  }
  return { left, right, top, bottom };
}

/**
 * 用同一 (az, el) 的 ID 缓冲测出指定零件组在**旋转后掩膜坐标系**里的像素质心。
 *
 * `anchors`: [{ name, parts: ['p079','p081'] }]。返回每个锚点的 mask 像素坐标、像素数，
 * 以及 `bufferPx`（ID 缓冲原始坐标，便于回查）。ID 缓冲与掩膜尺寸不同，这里按比例换算，
 * 保证锚点与「交给评分函数的掩膜」是同一套坐标。
 */
export function computeIdAnchors(idInfo, roll, anchors, targetSize = null) {
  if (!idInfo || !idInfo.idMap || !Array.isArray(idInfo.partIds) || !Array.isArray(anchors)) return null;
  const rot = rotateIdMap(idInfo.idMap, idInfo.w, idInfo.h, roll);
  const scaleX = targetSize ? targetSize.w / rot.w : 1;
  const scaleY = targetSize ? targetSize.h / rot.h : 1;
  const indexOf = new Map();
  idInfo.partIds.forEach((pid, i) => indexOf.set(String(pid), i + 1));
  const out = [];
  for (const a of anchors) {
    const ids = new Set((a.parts || []).map((p) => indexOf.get(String(p))).filter((v) => v > 0));
    if (!ids.size) { out.push({ name: a.name, parts: a.parts || [], error: 'part-not-in-id-buffer', pixels: 0 }); continue; }
    let sx = 0, sy = 0, n = 0;
    for (let y = 0; y < rot.h; y++) {
      for (let x = 0; x < rot.w; x++) {
        if (ids.has(rot.idMap[y * rot.w + x])) { sx += x; sy += y; n++; }
      }
    }
    out.push({
      name: a.name,
      parts: a.parts || [],
      pixels: n,
      bufferPx: n ? { x: +(sx / n).toFixed(2), y: +(sy / n).toFixed(2) } : null,
      maskPx: n ? { x: +((sx / n) * scaleX).toFixed(2), y: +((sy / n) * scaleY).toFixed(2) } : null,
      bufferSize: [rot.w, rot.h],
      scaleToMask: [+scaleX.toFixed(6), +scaleY.toFixed(6)],
    });
  }
  return out;
}

/**
 * 归因列表。`extra` 可按 part 追加附加字段（例如颜色归因的 `targetColorClass`）。
 * 附加字段只增不改：既有调用方读 `{part,count,ratio}` 的行为完全不变。
 */
function toAttributionList(counts, extra = null) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (!total) return [];
  return Object.entries(counts)
    .map(([part, count]) => ({
      part,
      count,
      ratio: Math.round((count / total) * 10000) / 10000,
      ...(extra ? extra(part) : null),
    }))
    .sort((a, b) => b.count - a.count);
}

/**
 * 将 2D 差异归因到 3D 零件：
 * 1. excessParts：仅在模型出现的蓝区域（由哪些零件引起）
 * 2. colorMismatchParts：重叠但粗色类不匹配的区域
 * 3. missingAdjacentParts：仅在实拍出现的红区域（相邻最近的零件）
 */
export function computeAttribution(pair, idInfo, shotRoll = 0) {
  if (!pair || !idInfo || !idInfo.idMap || !idInfo.partIds || !idInfo.partIds.length) {
    return { excessParts: [], colorMismatchParts: [], missingAdjacentParts: [] };
  }
  const { A, B, W, H, ca, cb, scale, cameraTransform } = pair;
  if (!ca || !cb || !scale) {
    return { excessParts: [], colorMismatchParts: [], missingAdjacentParts: [] };
  }
  const partIds = idInfo.partIds;
  const rot = rotateIdMap(idInfo.idMap, idInfo.w, idInfo.h, shotRoll);
  const srcW = cameraTransform ? cameraTransform.origW : B.w;
  const srcH = cameraTransform ? cameraTransform.origH : B.h;

  // 最近邻重采样到与原始渲染预处理图 (srcW × srcH) 相同的分辨率
  const bIdMap = new Uint16Array(srcW * srcH);
  for (let by = 0; by < srcH; by++) {
    const sy = Math.min(rot.h - 1, Math.floor((by / srcH) * rot.h));
    const bRow = by * srcW;
    const sRow = sy * rot.w;
    for (let bx = 0; bx < srcW; bx++) {
      const sx = Math.min(rot.w - 1, Math.floor((bx / srcW) * rot.w));
      bIdMap[bRow + bx] = rot.idMap[sRow + sx];
    }
  }

  const ma = padMask(A.mask, A.w, A.h, W, H);
  const mb = padMask(B.mask, B.w, B.h, W, H);
  const excess = Object.create(null);
  const colorMismatch = Object.create(null);
  // 颜色归因的**目标色证据**：每个零件在失配像素上，实拍那一侧到底是什么粗色类。
  // 没有它，下游只能拿「层带主色」去猜目标色（实测会把红猜成橙黄，于是把零件改成错色）。
  // 这里按零件累计实拍色类直方图，取主导类；只输出粗色类名，不在这里绑定 LDraw 色号。
  const colorMatchPhotoClass = Object.create(null);
  const missingAdj = Object.create(null);

  const lookupPartIdx = (x, y) => {
    const [iqx, iqy] = cameraTransform
      ? cameraTransform.mapPoint(x, y)
      : [Math.round(cb.x + (x - ca.x) / scale), Math.round(cb.y + (y - ca.y) / scale)];
    if (iqx >= 0 && iqx < srcW && iqy >= 0 && iqy < srcH) return bIdMap[iqy * srcW + iqx];
    return 0;
  };

  // 第一遍：excess 与 colorMismatch，并构建对齐后的模型像素栅格用于邻域搜索
  const bGrid = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const a = ma[y * W + x];
      let b = 0;
      const qx = Math.round(cb.x + (x - ca.x) / scale);
      const qy = Math.round(cb.y + (y - ca.y) / scale);
      if (qx >= 0 && qx < B.w && qy >= 0 && qy < B.h) {
        b = mb[qy * B.w + qx];
      }
      if (b) bGrid[y * W + x] = 1;

      if (b && !a) {
        const partIdx = lookupPartIdx(x, y);
        if (partIdx > 0 && partIdx <= partIds.length) {
          const pId = partIds[partIdx - 1];
          excess[pId] = (excess[pId] || 0) + 1;
        }
      } else if (a && b) {
        const classA = (x < A.w && y < A.h && A.classes) ? A.classes[y * A.w + x] : 0;
        const classB = B.classes ? B.classes[qy * B.w + qx] : 0;
        if (classA > 0 && classB > 0 && classA !== classB) {
          const partIdx = lookupPartIdx(x, y);
          if (partIdx > 0 && partIdx <= partIds.length) {
            const pId = partIds[partIdx - 1];
            colorMismatch[pId] = (colorMismatch[pId] || 0) + 1;
            const hist = colorMatchPhotoClass[pId] || (colorMatchPhotoClass[pId] = Object.create(null));
            hist[classA] = (hist[classA] || 0) + 1;
          }
        }
      }
    }
  }

  // 第二遍：missingAdjacency（实拍独有区域相邻模型零件）
  const RADIUS = 6;
  const offsets = [];
  for (let dy = -RADIUS; dy <= RADIUS; dy++) {
    for (let dx = -RADIUS; dx <= RADIUS; dx++) {
      const d2 = dx * dx + dy * dy;
      if (d2 > 0 && d2 <= RADIUS * RADIUS) {
        offsets.push({ dx, dy, d2 });
      }
    }
  }
  offsets.sort((p, q) => p.d2 - q.d2);

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const a = ma[y * W + x];
      if (!a || bGrid[y * W + x]) continue; // 仅照片为前景且模型为背景的位置

      let nearestPartId = null;
      for (let i = 0; i < offsets.length; i++) {
        const nx = x + offsets[i].dx, ny = y + offsets[i].dy;
        if (nx >= 0 && nx < W && ny >= 0 && ny < H && bGrid[ny * W + nx]) {
          const pIdx = lookupPartIdx(nx, ny);
          if (pIdx > 0 && pIdx <= partIds.length) {
            nearestPartId = partIds[pIdx - 1];
            break;
          }
        }
      }
      if (nearestPartId) {
        missingAdj[nearestPartId] = (missingAdj[nearestPartId] || 0) + 1;
      }
    }
  }

  return {
    excessParts: toAttributionList(excess),
    colorMismatchParts: toAttributionList(colorMismatch, (part) => {
      const hist = colorMatchPhotoClass[part];
      if (!hist) return null;
      let best = null;
      let bestN = 0;
      for (const [cls, n] of Object.entries(hist)) {
        if (n > bestN) { best = cls; bestN = n; }
      }
      const idx = Number(best);
      const name = Number.isInteger(idx) && COLOR_CLASS_NAMES[idx] ? COLOR_CLASS_NAMES[idx] : null;
      if (!name) return null;
      return {
        // 实拍在该零件失配像素上的主导粗色类 → 这就是「应该改成什么颜色」的证据。
        targetColorClass: name,
        targetColorPurity: Math.round((bestN / (colorMismatch[part] || 1)) * 10000) / 10000,
      };
    }),
    missingAdjacentParts: toAttributionList(missingAdj),
  };
}

/** 批量对账（三模式）：
 *  - joint（默认，联合标定）：a) 每张照片先 320px 粗扫 az∈{标注±30 步15}×4 滚转，按 jointScore 取该照片最优 (az_i, roll_i)；
 *    b) 全局 yaw 偏移 Δ = 各照片 (az_i − 标注az) 的分数加权圆周中位数 —— 全组只允许一个共享偏移，
 *       单张照片的偶然高分（择优虚高）无法再单独抬分；c) 正式打分统一 az=标注az+Δ、roll 冻结为粗扫 roll_i、
 *    el 用标注值，不做任何逐照片优化。
 *  - sweep（旧行为原样保留）：每张照片在 ±20° 步 10° 方位角 × 4 滚转内逐照片取最优，score 沿用旧公式。
 *  - fixed：只按清单姿态渲染 + 4 向滚转择优（不做方位角扫描），用 jointScore，适合批量变体筛选。
 *  kind:'manual'（说明书页）一等支持：掩膜走 extractManualMask（近白即背景，无椭圆保底 / 不标 degraded）；
 *  在上面各模式的方位角择优基础上叠加 elevation 扫描（默认 MANUAL_EL_FROM..MANUAL_EL_TO 步 MANUAL_EL_STEP，
 *  opts.manualEls 可覆盖为任意角度数组；标注 elevation 始终并入候选）；报告条目带 kind:'manual' + source:'manual'。
 *  逐张 report 新增 structureSim / roll / poseAz（正式打分姿态），保留 silhouetteIoURaw / scale / bestAz 作诊断。
 *  写 outDir/<id>.png 三联图与 outDir/report.json，返回汇总对象。
 *  报告的顶层 provenance 字段（见 src/core/diff-provenance.js）只记录本次对账的**输入身份**：
 *  模型 / 照片清单 / 实际读取过的照片字节 / 渲染参数 / 权重 / 代码与资产指纹。它只增字段，
 *  不参与任何评分、门禁与权重计算，也不改动 report 里既有字段的取值。 */
/**
 * 多视图拓扑与结构否决门禁（纯函数，防止平视高分平均掉端面/正交视图的致命结构错误）：
 * 若任意非降级（!degraded）视图出现：
 *   - 单图总分 score < 0.48，或
 *   - 内部色块结构与颜色同时失配（structureSim < 0.22 且 colorSim < 0.25）
 * 则判定存在“主干拓扑/端面结构失配”，passed = false，并输出具体原因。
 *
 * 范围（range）规则：门禁只对**整机视角**下结论。`rows[].scope` 为 `partial`（被显式放行的
 * 局部拆解/特写，见 diff/photo-scope.js）/ `module` / `mechanism` 的行**不参与**整机否决——
 * 特写的轮廓不是整机轮廓，拿它判「整机结构错」与拿它判「整机结构对」一样荒谬。
 * 反过来，**一个整机视角都没有**时不能算通过：那说明这一份根本量不到整机
 * （旧行为下 `diff --photo <detail>` 只出一张特写，也能在 score≥0.6 时退出 0 = 降级假绿）。
 * `scope` 缺省（手工构造的行）按整机视角处理，保持既有调用方与单测不变。
 */
export function evaluateStructuralGate(scoredRows) {
  const isWholeModelRow = (r) => r.scope === undefined || r.scope === null || r.scope === 'whole-model';
  const scoredRowsAll = (scoredRows || []).filter((r) => r && r.score != null);
  if (!scoredRowsAll.length) return { passed: true, minPhotoScore: null, failedViews: [] };
  // 先判范围、再判降级：否则「唯一的整机视角恰好降级」会先落到下面的降级豁免，
  // 让一份根本没有整机视角的报告（例如 `diff --photo <detail>`）拿到 passed:true。
  if (!scoredRowsAll.some(isWholeModelRow)) {
    // 只有局部视角：分数仍然算出来（单图诊断），但**不能**给它整机通过的结论
    return {
      passed: false,
      minPhotoScore: +Math.min(...scoredRowsAll.map((r) => r.score)).toFixed(4),
      failedViews: [],
      noWholeModelView: true,
      excludedScopes: [...new Set(scoredRowsAll.map((r) => String(r.scope ?? r.kind ?? '(未标注)')))],
      reason: '本次参与打分的视角里没有整机视角（exterior / top / bottom / manual），'
        + `只有 ${scoredRowsAll.map((r) => `${r.id}(${r.scope ?? r.kind})`).join('、')}：局部拆解/特写/子模块不能作为整机通过结论；`
        + '补拍整机外观照后重跑，或明确只把它当单图诊断',
    };
  }
  // 整机视角全部降级时保持既有豁免（降权证据另有 maskQuality / --strict-degraded 记账），口径不变
  const valid = scoredRowsAll.filter((r) => !r.degraded && isWholeModelRow(r));
  if (!valid.length) return { passed: true, minPhotoScore: null, failedViews: [] };
  // 既有场景（全部是整机视角）下与旧实现逐位相同；显式放行的局部视角不进 minPhotoScore，
  // 否则一个 0.2 的特写会把「整机视角全过」的报告写成 minPhotoScore=0.2。
  const minPhotoScore = Math.min(...valid.map((r) => r.score));
  const failedViews = [];
  for (const r of valid) {
    const lowScore = r.score < 0.48;
    const lowStructAndColor = (r.structureSim ?? 1) < 0.22 && (r.colorSim ?? 1) < 0.25;
    const hasPos = r.positionSim !== undefined;
    const lowIoU = hasPos && (r.silhouetteIoU ?? 0) < 0.54;
    const lowPeripheral = hasPos && (r.peripheralIoU ?? 1) < 0.42;
    const chiralFail = hasPos && r.chiralMismatch === true;
    if (lowScore || lowStructAndColor || lowIoU || lowPeripheral || chiralFail) {
      const reasons = [];
      if (chiralFail) {
        reasons.push(`轴对称破坏/风车状偏置（photoSymmetry=${(r.photoSymmetry ?? 0).toFixed(3)} vs renderSymmetry=${(r.renderSymmetry ?? 0).toFixed(3)}，实拍轴对称而模型外挑臂/立柱偏置一侧）`);
      }
      if (lowPeripheral) {
        reasons.push(`外围悬臂/立柱/端头零件位置失配（peripheralIoU=${(r.peripheralIoU ?? 0).toFixed(3)} < 0.420，四周构件跨度或位置错位）`);
      }
      if (lowIoU) {
        reasons.push(`整体零件轮廓位置重合度不足（silhouetteIoU=${(r.silhouetteIoU ?? 0).toFixed(3)} < 0.540）`);
      }
      if (lowScore || lowStructAndColor || !reasons.length) {
        reasons.push(`拓扑/结构失配（score=${r.score.toFixed(3)}, structureSim=${(r.structureSim ?? 0).toFixed(3)}）`);
      }
      failedViews.push({
        id: r.id,
        kind: r.kind,
        score: +r.score.toFixed(4),
        silhouetteIoU: +(r.silhouetteIoU ?? 0).toFixed(4),
        ...(hasPos ? {
          positionSim: +(r.positionSim ?? 0).toFixed(4),
          peripheralIoU: +(r.peripheralIoU ?? 0).toFixed(4),
          photoSymmetry: +(r.photoSymmetry ?? 0).toFixed(4),
          renderSymmetry: +(r.renderSymmetry ?? 0).toFixed(4),
          chiralMismatch: !!r.chiralMismatch,
        } : {}),
        colorSim: +(r.colorSim ?? 0).toFixed(4),
        structureSim: +(r.structureSim ?? 0).toFixed(4),
        reason: `视图 ${r.id} 出现致命零件位置/结构失配：${reasons.join('；')}。禁止靠颜色或侧视平均分蒙混过关`,
      });
    }
  }
  return {
    passed: failedViews.length === 0,
    minPhotoScore: +minPhotoScore.toFixed(4),
    failedViews,
  };
}

/** 纯 Node CPU 正交渲染会话（无浏览器回退路径：--no-browser 或 Chromium 启动失败时启用）。
 *  返回与 createRenderSession 相同的 { shot, idShot, stats, close } 接口，使后续打分与门禁管线零分叉。 */

