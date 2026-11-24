import { carveVisualHull, fitHullToParts, resolveViewPose, analyzeVisualHullViews, cleanMaskForHull } from '../visual-hull.js';
import { rotatePrepared, maskBBox } from '../diff.js';

/**
 * 在多视角照片诊断中运行 Visual Hull 雕刻、Pose 消费与去重分析。
 */
export async function runVisualHullDiagnosis({
  model,
  catalog,
  frontPhotos,
  sidePhotos,
  topPhotos,
  poseCalibration,
  selectedProfile,
  solvedDimensions,
  opts = {},
}) {
  const effectiveCalibration = Array.isArray(opts.poseCalibration) && opts.poseCalibration.length
    ? opts.poseCalibration
    : poseCalibration;

  const allCandidatePhotos = [...frontPhotos, ...sidePhotos, ...topPhotos].map((it) => {
    const poseInfo = resolveViewPose(it.photo, effectiveCalibration);
    return { ...it, ...poseInfo };
  });

  const viewAnalysis = analyzeVisualHullViews(allCandidatePhotos, opts);
  const usableViewRecords = viewAnalysis.usableViews.map((it) => {
    const rot90 = it.adoptedPose.roll ? Math.round(it.adoptedPose.roll / 90) * 90 : 0;
    const orientedMask = rot90 === it.appliedRot90
      ? it.maskInfo
      : (rot90 ? rotatePrepared(it.rawMaskInfo || it.maskInfo, rot90) : (it.rawMaskInfo || it.maskInfo));
    const cleaned = cleanMaskForHull(orientedMask.mask, orientedMask.w, orientedMask.h);
    const bbox = maskBBox(cleaned.mask, orientedMask.w, orientedMask.h);
    const camRoll = -(it.adoptedPose.roll - rot90);
    return {
      it,
      orientedMask,
      cleanedMask: cleaned.mask,
      bbox,
      camRoll,
      audit: {
        photoId: it.photoId,
        file: it.file,
        declaredPose: it.declaredPose,
        adoptedPose: it.adoptedPose,
        poseSource: it.poseSource,
        poseReason: it.poseReason,
        isClipped: it.isClipped,
        bbox,
      },
    };
  });

  const hasNonRect = viewAnalysis.usableViews.some((it) => {
    let area = 0;
    const m = it.maskInfo.mask;
    for (let i = 0; i < m.length; i++) if (m[i]) area++;
    const bboxArea = (it.bw || 1) * (it.bh || 1);
    return (area / bboxArea) < 0.92;
  }) || (selectedProfile && selectedProfile.some((b) => b.widthStuds !== solvedDimensions.xStuds));

  let visualHull = {
    enabled: false,
    strategyUsed: 'band-fallback',
    degraded: viewAnalysis.degraded || (hasNonRect && !viewAnalysis.canCarve),
    reason: !viewAnalysis.canCarve
      ? viewAnalysis.reason
      : (!hasNonRect && !opts.visualHull ? 'rectangular-profile-sufficient' : 'not-run'),
    usableViews: usableViewRecords.map((r) => r.audit),
    droppedViews: viewAnalysis.droppedViews,
    viewCoverage: viewAnalysis.viewCoverage,
    voxelCount: 0,
    count: 0,
    fillRatio: 0,
    fitStats: null,
    grid: null,
  };

  if (viewAnalysis.canCarve && (hasNonRect || opts.visualHull)) {
    try {
      const viewMasks = usableViewRecords.map((r) => ({
        az: r.it.adoptedPose.az,
        el: r.it.adoptedPose.el,
        roll: r.camRoll,
        mask: r.cleanedMask,
        w: r.orientedMask.w,
        h: r.orientedMask.h,
        colorImg: r.orientedMask.rgba || null,
        bbox: r.bbox || undefined,
      }));
      const vhDims = {
        xStuds: solvedDimensions.xStuds,
        yPlates: solvedDimensions.yPlates,
        zStuds: solvedDimensions.zStuds,
      };
      const vhGrid = carveVisualHull(viewMasks, vhDims, { align: 'bbox' });
      const voxelCount = vhGrid.count();
      if (voxelCount > 0) {
        let fitStats = null;
        try {
          const fitted = fitHullToParts(vhGrid, {
            catalog,
            name: model?.meta?.name || 'Visual Hull Model',
            useSlopes: opts.useSlopes !== false,
            ...(opts.bom ? { bom: opts.bom } : {}),
            ...(opts.edgeGuided ? { edgeGuided: true } : {}),
            ...(opts.edgeGradient ? { edgeGradient: opts.edgeGradient } : {}),
            ...(opts.edgeGuided ? {
              photoViews: usableViewRecords.map((r) => ({
                rgba: r.orientedMask.rgba,
                mask: r.cleanedMask,
                width: r.orientedMask.w,
                height: r.orientedMask.h,
                azimuth: r.it.adoptedPose.az,
                elevation: r.it.adoptedPose.el,
              })),
            } : {}),
          });
          fitStats = fitted.stats;
        } catch {
          fitStats = null;
        }
        visualHull = {
          enabled: true,
          strategyUsed: 'visual-hull',
          degraded: viewAnalysis.degraded,
          reason: viewAnalysis.reason,
          usableViews: usableViewRecords.map((r) => r.audit),
          droppedViews: viewAnalysis.droppedViews,
          viewCoverage: viewAnalysis.viewCoverage,
          voxelCount,
          count: voxelCount,
          fillRatio: vhGrid.fillRatio(),
          fitStats,
          grid: vhGrid,
        };
      } else {
        visualHull = {
          ...visualHull,
          strategyUsed: 'band-fallback',
          degraded: true,
          reason: 'empty-voxel-hull',
        };
      }
    } catch (err) {
      visualHull = {
        ...visualHull,
        strategyUsed: 'band-fallback',
        degraded: true,
        reason: `visual-hull-error:${err?.message || err}`,
      };
    }
  }

  return visualHull;
}
