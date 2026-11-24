// 照片转模型统一诊断与初始化工具链（Node 侧，不进 viewer bundle）。
// - initPhotoSet: 扫描目录、读分辨率与 SHA-256、自动提议主体框（proposeSubject）、推断机位，生成 photoset
// - proposeSubject: Otsu 阈值 + 中心连通分量智能主体框提议，并用 extractPhotoMask 验证是否消除 degraded
// - diagnoseConversion: 闭环诊断器（3D 包围盒比例反解 dimensionSolver、机位标定 poseCalibration、
//   逐层宽度剖面与颜色差异 layerProfile、空闲凸点与改模处方 prescriptions）

import fs from 'node:fs';
import path from 'node:path';
import { rgbaToLab, extractPhotoMask, extractPhotoMaskCached, extractRenderMask, createRenderSession, getModelGeometries, labColorClass, COLOR_CLASS_NAMES, frameClipped, rotatePrepared } from './diff.js';
import { computeModelSpan, solveDimensions, calibratePoses, computeLayerProfile, classifyLayerShape, filterMainForegroundMask } from './convert/layer-profile.js';
import { angDist } from './convert/subject.js';
import { solveToIntegerGrid, analyzePartPositionSymmetry, findFreeStuds, analyzeSeamContinuity, detectCentralHole, pickHoleVerdict, generatePrescriptions } from './convert/seam-symmetry.js';
import { reconstructFromL4Layers } from './convert/l4-layers.js';
import { runVisualHullDiagnosis } from './convert/vh-diagnose.js';

export { angDist, proposeSubject, initPhotoSet } from './convert/subject.js';
export { computeModelSpan, solveDimensions, calibratePoses, computeLayerProfile, SHAPE_CANDIDATE_PARTS, SHAPE_LABELS, classifyLayerShape } from './convert/layer-profile.js';
export { findFreeStuds, analyzePartPositionSymmetry, analyzeSeamContinuity, generatePrescriptions, solveToIntegerGrid, detectCentralHole, pickHoleVerdict } from './convert/seam-symmetry.js';
export { COLOR_CLASS_TO_LDRAW, COLOR_CLASS_ALTS, colorClassToLdraw, BRICK_TILES, PLATE_TILES, tileFootprint, buildBaselineModel, normalizeScaffoldBands, planScaffoldSymmetry, planScaffold, generateScaffoldCode } from './convert/scaffold-plan.js';

// ------------------------------------------------------------------ 综合闭环诊断器
/**
 * diagnoseConversion: 照片转模型闭环诊断器
 */
export async function diagnoseConversion(model, catalog, photoSet, photoDir, opts = {}) {
  const modelSpan = computeModelSpan(model, catalog);
  const dir = path.resolve(photoDir);
  const photos = photoSet?.photos || [];

  // 1. 收集对账照片的长宽比信息
  const photoAspects = { sources: {} };
  const frontPhotos = [];
  const sidePhotos = [];
  const topPhotos = [];

  for (const p of photos) {
    if (p.kind !== 'exterior' && p.kind !== 'top' && p.kind !== 'manual' && p.kind !== 'bottom') continue;
    if (p.state && p.state !== 'closed') continue;

    const fullPath = path.isAbsolute(p.file) ? p.file : path.join(dir, p.file);
    if (!fs.existsSync(fullPath)) continue;

    const fileBuf = fs.readFileSync(fullPath);
    const az = p.azimuth ?? 0;
    const el = p.elevation ?? (p.kind === 'top' ? 88 : p.kind === 'bottom' ? -88 : 0);
    const whiteRescue = Boolean(p.whiteRescue ?? opts.whiteRescue);
    const symmetricRescue = Boolean(p.symmetricRescue ?? opts.symmetricRescue ?? whiteRescue);
    // 走 diff.js 的照片掩膜缓存：同一张照片在 calibratePoses / scorePair 里会被反复抽掩膜，
    // 这里先抽一次，后面扫描方位角时直接命中（纯函数缓存，不改变任何数值）。
    let rawMaskInfo = await extractPhotoMaskCached(fileBuf, {
      subject: p.subject,
      foregroundMask: p.foregroundMask ?? null,
      dir: photoDir,
      height: 320,
      elevation: el,
      whiteRescue,
      symmetricRescue,
    });
    if (rawMaskInfo.degraded && opts.whiteRescue === undefined && p.whiteRescue === undefined) {
      const rescued = await extractPhotoMaskCached(fileBuf, {
        subject: p.subject,
        foregroundMask: p.foregroundMask ?? null,
        dir: photoDir,
        height: 320,
        elevation: el,
        whiteRescue: true,
        symmetricRescue: true,
      });
      if (!rescued.degraded) rawMaskInfo = rescued;
    }
    const appliedRot90 = p.roll ? Math.round(p.roll / 90) * 90 : 0;
    const maskRotated = appliedRot90 ? rotatePrepared(rawMaskInfo, appliedRot90) : rawMaskInfo;
    const cleanMask = filterMainForegroundMask(maskRotated.mask, maskRotated.w, maskRotated.h);
    const maskInfo = cleanMask === maskRotated.mask ? maskRotated : { ...maskRotated, mask: cleanMask };
    const isClipped = frameClipped(maskInfo) !== null;

    let minX = maskInfo.w, maxX = -1, minY = maskInfo.h, maxY = -1;
    for (let y = 0; y < maskInfo.h; y++) {
      for (let x = 0; x < maskInfo.w; x++) {
        if (maskInfo.mask[y * maskInfo.w + x]) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    if (maxX >= minX && maxY >= minY) {
      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      const aspect = +(bw / bh).toFixed(3);

      const item = { photo: p, maskInfo, rawMaskInfo, appliedRot90, isClipped, aspect, bw, bh };

      if (Math.abs(el) >= 70) {
        topPhotos.push(item);
      } else if (angDist(az, 0) <= 25 || angDist(az, 180) <= 25) {
        frontPhotos.push(item);
      } else if (angDist(az, 90) <= 25 || angDist(az, 270) <= 25) {
        sidePhotos.push(item);
      } else {
        frontPhotos.push(item);
      }
    }
  }

  // 优选未裁切的照片长宽比
  const pickBestAspect = (list) => {
    const unclipped = list.filter((it) => !it.isClipped && !it.maskInfo.degraded);
    return unclipped[0] || list.find((it) => !it.isClipped) || list[0] || null;
  };

  const bestFront = pickBestAspect(frontPhotos);
  const bestSide = pickBestAspect(sidePhotos);
  const bestTop = pickBestAspect(topPhotos);

  if (bestFront) {
    photoAspects.targetXY = bestFront.aspect;
    photoAspects.sources.xy = { photoId: bestFront.photo.id, clipped: bestFront.isClipped };
  }
  if (bestSide) {
    photoAspects.targetZY = bestSide.aspect;
    photoAspects.sources.zy = { photoId: bestSide.photo.id, clipped: bestSide.isClipped };
  }
  if (bestTop) {
    photoAspects.targetXZ = bestTop.aspect;
    photoAspects.sources.xz = { photoId: bestTop.photo.id, clipped: bestTop.isClipped };
  }

  const bottomOrtho = pickBestAspect(topPhotos.filter((it) => (it.photo.elevation ?? 0) <= -70));
  const topOrtho = pickBestAspect(topPhotos.filter((it) => (it.photo.elevation ?? 0) >= 70));
  const bestOrthoForXz = (bottomOrtho && !bottomOrtho.maskInfo.degraded ? bottomOrtho : null)
    || (topOrtho && !topOrtho.maskInfo.degraded ? topOrtho : null)
    || (bestTop && !bestTop.maskInfo.degraded ? bestTop : null);

  // 1) 三向包围盒比例反解
  const dimensionSolver = solveDimensions(modelSpan, photoAspects, {
    ...opts,
    base: opts.dimsBase ?? opts.base,
    orthoMask: opts.orthoMask ?? bestOrthoForXz?.maskInfo ?? null,
  });
  // 反解结果整理为可直接搭建的整数格尺寸（脚手架生成器的输入）
  const solvedDimensions = solveToIntegerGrid(dimensionSolver, photoAspects);
  if (dimensionSolver?.targets?.base) solvedDimensions.base = dimensionSolver.targets.base;
  if (dimensionSolver?.targets?.baseFallback) solvedDimensions.baseFallback = dimensionSolver.targets.baseFallback;
  if (dimensionSolver?.studPitchEstimate) solvedDimensions.studPitchEstimate = dimensionSolver.studPitchEstimate;

  // 准备渲染会话
  let session = opts.renderSession || null;
  let ownSession = false;
  if (!session && !opts.noRender) {
    try {
      let baked = opts.baked || null;
      if (!baked && opts.geom !== 'param') {
        // 走 diff.js 的进程内记忆化：同一 (model, catalog) 复用已烘焙的 LDraw 几何，
        // 省掉 4609 件目录下 ~50ms 的重复烘焙与 JSON.stringify。
        // opts.baked 显式传入时仍以调用方为准（兼容旧行为）。
        try {
          baked = await getModelGeometries(model, catalog);
        } catch {
          baked = null;   // LDraw 不可用时退回参数化几何（与旧逻辑一致：session 仍可创建）
        }
      }
      session = await createRenderSession(model, baked);
      ownSession = true;
    } catch (e) {
      // 渲染启动失败时记录并回退
      session = null;
    }
  }

  // 2) 机位偏差自动标定诊断
  let poseCalibration = [];
  if (session) {
    try {
      poseCalibration = await calibratePoses(session, model, catalog, photos, dir, opts);
    } catch (e) {
      poseCalibration = [{ error: e.message }];
    }
  }

  // 3) 逐层几何宽度剖面 + 颜色分布差异
  const refHoriz = bestFront || bestSide;
  let frontRenderMask = null;
  if (session) {
    try {
      const refAz = refHoriz?.photo?.azimuth ?? 0;
      const refEl = refHoriz?.photo?.elevation ?? 5;
      const refRoll = refHoriz?.photo?.roll ?? 0;
      const shotBuf = await session.shot({ az: refAz, el: refEl, w: 320, h: 320, ortho: true });
      frontRenderMask = await extractRenderMask(shotBuf);
      if (refRoll) frontRenderMask = rotatePrepared(frontRenderMask, refRoll);
    } catch {}
  }

  const frontPhotoMask = refHoriz?.maskInfo || null;
  const bands5 = computeLayerProfile(model, catalog, frontRenderMask, frontPhotoMask, {
    bands: 5,
    modelSpan,
  });
  const bands10 = computeLayerProfile(model, catalog, frontRenderMask, frontPhotoMask, {
    bands: 10,
    modelSpan,
  });

  // 4) 3D 零件位置镜像对称性（防风车状错位）与改模处方
  const symmetryDiagnosis = analyzePartPositionSymmetry(model, catalog);
  const allFreeStuds = findFreeStuds(model, catalog);
  // 4.1) 砖缝连续性（悬臂断连 / 垂直通缝）：纯几何，只读 partBoxes，不依赖渲染会话
  const seamDiagnosis = analyzeSeamContinuity(model, catalog, {
    window: opts.seamWindow,
    minSeamHeight: opts.minSeamHeight,
  });

  // 4.5) 顶/底正交图的中央孔洞与 4 重旋转对称检测（脚手架据此决定是否留中央空腔）
  const pickOrtho = (list, sign) => {
    const only = list.filter((it) => (sign > 0 ? (it.photo.elevation ?? 0) >= 70 : (it.photo.elevation ?? 0) <= -70));
    return pickBestAspect(only) || only[0] || null;
  };
  const holeOf = (item) => (item ? detectCentralHole(item.maskInfo, { photoId: item.photo.id }) : null);
  const topItem = pickOrtho(topPhotos, 1);
  const bottomItem = pickOrtho(topPhotos, -1);
  const topHole = holeOf(topItem);
  const bottomHole = holeOf(bottomItem);
  const orthoHole = {
    top: topHole,
    bottom: bottomHole,
    // 任一正交视角检出中央孔洞即视为镂空/笼状
    center: pickHoleVerdict(topHole, bottomHole),
  };
  const selectedProfile = (opts.bands === 10 ? bands10 : bands5);
  const prescriptions = generatePrescriptions(selectedProfile, allFreeStuds, modelSpan, symmetryDiagnosis, seamDiagnosis);

  // 4.6) 层带截面形状识别（P10）：只读本函数已经拿到的掩膜，**不新增任何渲染调用**
  //      （新增 shot 会拖慢 diagnose，并可能因为 session 复用改变既有诊断的数值与耗时基线）。
  //      正交截面取顶/底正交图中「未降级且未被裁切」的那张；竖直剪影取 refHoriz（层带剖面的同一张照片）。
  const shapeOrtho = [topItem, bottomItem]
    .filter((it) => it && it.maskInfo && !it.maskInfo.degraded)
    .sort((a, b) => (a.isClipped ? 1 : 0) - (b.isClipped ? 1 : 0))[0] || null;
  const shapeOrthoMask = shapeOrtho ? shapeOrtho.maskInfo : null;
  // 该正交图的视角决定它只能代表「最顶带」还是「最底带」的截面
  const orthoBandSide = shapeOrtho
    ? ((shapeOrtho.photo.elevation ?? 0) >= 70 ? 'top' : 'bottom')
    : null;
  const refAzimuth = refHoriz?.photo?.azimuth ?? 0;
  for (const b of selectedProfile) {
    const isTopBand = Number(b.fromTopPct) <= 0.5;
    const isBottomBand = Number.isFinite(b.toTopPct) && Number(b.toTopPct) >= 99.5;
    const orthoBandForThis = orthoBandSide === 'top' ? (isTopBand ? b.band : null)
      : orthoBandSide === 'bottom' ? (isBottomBand ? b.band : null)
        : null;
    let shape;
    try {
      shape = classifyLayerShape(b, {
        azimuth: refAzimuth,
        orthoMask: orthoBandForThis != null ? shapeOrthoMask : null,
        orthoBand: orthoBandForThis != null ? b.band : undefined,
      });
    } catch (e) {
      shape = { shapeHint: 'box', candidateParts: [], confidence: 0, reason: `形状识别失败：${e.message}` };
    }
    b.shapeHint = shape.shapeHint;
    if (shape.slopeDir) b.slopeDir = shape.slopeDir;
    b.shapeConfidence = shape.confidence;
    b.shapeReason = shape.reason;
    // 异形件排首位：既有的候选零件字段（scaffold 的 COURSES/build 层会读 candidateParts）若不存在则新增。
    const extra = Array.isArray(shape.extraCandidates) ? shape.extraCandidates : [];
    const prioritised = [...(shape.candidateParts || []), ...extra, ...(Array.isArray(b.candidateParts) ? b.candidateParts : [])];
    b.candidateParts = [...new Set(prioritised)];
  }

  if (ownSession && session) {
    await session.close().catch(() => {});
  }

  const visualHull = await runVisualHullDiagnosis({
    model, catalog, frontPhotos, sidePhotos, topPhotos,
    poseCalibration, selectedProfile, solvedDimensions, opts,
  });

  let l4Layers = null;
  if (opts.l4 !== false && photos.some((p) => p?.kind === 'interior' && (Number.isFinite(p.layer) || Number.isFinite(p.course) || Number.isFinite(p.yPlates)))) {
    try {
      const l4Res = await reconstructFromL4Layers({
        photoSet,
        photoDir: dir,
        dims: solvedDimensions,
        bom: opts.bom || null,
        wbRect: opts.wbRect || null,
        catalog,
      });
      if (l4Res?.ok) {
        l4Layers = { ok: true, stats: l4Res.stats, layers: l4Res.layers };
      }
    } catch { /* ignore l4 failure in mixed mode */ }
  }

  return {
    ok: true,
    modelSpan,
    dimensionSolver,
    solvedDimensions,
    ...(opts.archetype ? { archetype: opts.archetype } : {}),
    ...(bestOrthoForXz ? { bottomMaskSingleConnected: (bestOrthoForXz.maskInfo?.fgComponents?.count ?? 1) === 1 } : {}),
    symmetryDiagnosis,
    seamDiagnosis,
    orthoHole,
    poseCalibration,
    visualHull,
    ...(l4Layers ? { l4Layers } : {}),
    layerProfile: {
      bands: opts.bands === 10 ? 10 : 5,
      profile: selectedProfile,
      bands5,
      bands10,
    },
    freeStudsTotal: allFreeStuds.length,
    freeStuds: allFreeStuds.slice(0, 30),
    prescriptions,
  };
}

// ------------------------------------------------------------------ 5) 纯照片切片剖析器（无需先有模型）
/**
 * analyzeModelLayers: 纯图像分层/颜色/尺寸切片提取（给 Tier-2 模型的第 1 步工具）
 * 对 photoset 内的照片进行垂直分层剖面切片与水平对称性检测，输出每层的相对宽度、主导粗色类与候选零件尺度。
 */
export async function analyzeModelLayers(photoDir, photoSet, opts = {}) {
  const dir = path.resolve(photoDir);
  const pSet = typeof photoSet === 'string' ? JSON.parse(fs.readFileSync(photoSet, 'utf8')) : photoSet;
  const photos = pSet?.photos || [];
  const bands = opts.bands || 7;
  const targetPhoto = opts.photo ? String(opts.photo) : null;

  const photoResults = [];
  let detectedSymmetry = 'unknown';

  for (const p of photos) {
    if (targetPhoto && p.id !== targetPhoto) continue;
    if (p.kind !== 'exterior' && p.kind !== 'top' && p.kind !== 'manual' && p.kind !== 'detail') continue;
    if (p.state && p.state !== 'closed') continue;

    const fullPath = path.isAbsolute(p.file) ? p.file : path.join(dir, p.file);
    if (!fs.existsSync(fullPath)) continue;

    const fileBuf = fs.readFileSync(fullPath);
    const el = p.elevation ?? (p.kind === 'top' ? 88 : null);
    const whiteRescue = Boolean(p.whiteRescue ?? opts.whiteRescue);
    const symmetricRescue = Boolean(p.symmetricRescue ?? opts.symmetricRescue ?? whiteRescue);
    let maskInfo = await extractPhotoMask(fileBuf, {
      subject: p.subject,
      foregroundMask: p.foregroundMask ?? null,
      dir: photoDir,
      height: 320,
      elevation: el,
      whiteRescue,
      symmetricRescue,
    });
    if (maskInfo.degraded && opts.whiteRescue === undefined && p.whiteRescue === undefined) {
      const rescued = await extractPhotoMask(fileBuf, {
        subject: p.subject,
        foregroundMask: p.foregroundMask ?? null,
        dir: photoDir,
        height: 320,
        elevation: el,
        whiteRescue: true,
        symmetricRescue: true,
      });
      if (!rescued.degraded) maskInfo = rescued;
    }
    if (p.roll) maskInfo = rotatePrepared(maskInfo, p.roll);
    const cleanMask = filterMainForegroundMask(maskInfo.mask, maskInfo.w, maskInfo.h);
    const mask = cleanMask;
    const { w, h } = maskInfo;

    // 前景连通边界与行宽统计
    let minX = w, maxX = -1, minY = h, maxY = -1;
    const rowWidths = [];
    for (let y = 0; y < h; y++) {
      let l = w, r = -1;
      for (let x = 0; x < w; x++) {
        if (mask[y * w + x]) {
          if (x < l) l = x;
          if (x > r) r = x;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
      if (l <= r) {
        rowWidths.push({ y, w: r - l + 1 });
      }
    }

    if (maxX < minX || maxY < minY) continue;

    const boxW = maxX - minX + 1;
    const boxH = maxY - minY + 1;
    const maxRowW = rowWidths.length ? Math.max(...rowWidths.map((o) => o.w)) : boxW;
    const aspect = +(boxW / boxH).toFixed(3);

    // Lab 颜色转换
    let lab = null;
    if (maskInfo.rgba) {
      lab = rgbaToLab(maskInfo.rgba, w * h);
    }

    // 垂直切片剖面（从顶部到低部，即 y 从 minY 到 maxY）
    const slices = [];
    for (let k = 0; k < bands; k++) {
      const f0 = k / bands;
      const f1 = (k + 1) / bands;
      const y0 = Math.round(minY + f0 * boxH);
      const y1 = Math.round(minY + f1 * boxH);

      let bandW = 0;
      for (const o of rowWidths) {
        if (o.y >= y0 && o.y < y1) bandW = Math.max(bandW, o.w);
      }
      const relWidth = +(bandW / maxRowW).toFixed(3);

      const colorVotes = new Int32Array(COLOR_CLASS_NAMES.length);
      let fgCount = 0;
      if (lab) {
        for (let y = y0; y < y1 && y < h; y++) {
          for (let x = 0; x < w; x++) {
            const idx = y * w + x;
            if (mask[idx]) {
              const cls = labColorClass(lab[idx * 3], lab[idx * 3 + 1], lab[idx * 3 + 2]);
              colorVotes[cls]++;
              fgCount++;
            }
          }
        }
      }

      const significantColors = [];
      let dominant = null;
      let maxVotes = 0;
      if (fgCount > 0) {
        for (let c = 0; c < COLOR_CLASS_NAMES.length; c++) {
          const ratio = +(colorVotes[c] / fgCount).toFixed(3);
          if (colorVotes[c] > maxVotes) {
            maxVotes = colorVotes[c];
            dominant = COLOR_CLASS_NAMES[c];
          }
          if (ratio >= 0.08) {
            significantColors.push({ color: COLOR_CLASS_NAMES[c], ratio });
          }
        }
      }

      slices.push({
        layer: k + 1,
        fromTopPct: +(f0 * 100).toFixed(1),
        toTopPct: +(f1 * 100).toFixed(1),
        relWidth,
        dominantColor: dominant,
        colors: significantColors,
      });
    }

    // 若为俯视/仰视正交照片 (|el| >= 70)，检测 4-fold 旋转对称性与象限分布
    let topDownSymmetry = null;
    if (Math.abs(el) >= 70) {
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      let q1 = 0, q2 = 0, q3 = 0, q4 = 0;
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          if (mask[y * w + x]) {
            if (x >= cx && y <= cy) q1++;
            else if (x < cx && y <= cy) q2++;
            else if (x < cx && y > cy) q3++;
            else q4++;
          }
        }
      }
      const totalQ = q1 + q2 + q3 + q4 || 1;
      const quadRatios = [+(q1 / totalQ).toFixed(3), +(q2 / totalQ).toFixed(3), +(q3 / totalQ).toFixed(3), +(q4 / totalQ).toFixed(3)];
      const maxQuadDiff = Math.max(...quadRatios) - Math.min(...quadRatios);
      const isRadial4 = maxQuadDiff < 0.08;
      topDownSymmetry = {
        quadRatios,
        maxQuadDiff: +maxQuadDiff.toFixed(3),
        isRadial4,
      };
      if (isRadial4) detectedSymmetry = 'radial-4';
    }

    photoResults.push({
      photoId: p.id,
      file: p.file,
      azimuth: p.azimuth ?? 0,
      elevation: el,
      aspectRatio: aspect,
      degraded: !!maskInfo.degraded,
      maskConfidence: maskInfo.confidence || 0.95,
      slices,
      topDownSymmetry,
    });
  }

  return {
    ok: true,
    bands,
    detectedSymmetry,
    photos: photoResults,
  };
}

