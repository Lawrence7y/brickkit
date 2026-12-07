// 照片转模型统一诊断与初始化工具链（Node 侧，不进 viewer bundle）。
// - initPhotoSet: 扫描目录、读分辨率与 SHA-256、自动提议主体框（proposeSubject）、推断机位，生成 photoset
// - proposeSubject: Otsu 阈值 + 中心连通分量智能主体框提议，并用 extractPhotoMask 验证是否消除 degraded
// - diagnoseConversion: 闭环诊断器（3D 包围盒比例反解 dimensionSolver、机位标定 poseCalibration、
//   逐层宽度剖面与颜色差异 layerProfile、空闲凸点与改模处方 prescriptions）

import fs from 'node:fs';
import { rgbaToLab, extractRenderMask, createRenderSession, getModelGeometries, labColorClass, COLOR_CLASS_NAMES, frameClipped, rotatePrepared } from './diff.js';
// 照片目录 / 照片文件的 fail-closed 读取边界（P1-3）：非法 photoDir、越界路径、不可解码文件
// 一律返回具名 warning 并跳过，绝不抛未捕获异常。合法输入的行为与旧实现逐位相同。
import { normalizePhotoDir, readPhotoMask, toPhotoWarning, isPhotoPathSafe } from './convert/photo-io.js';
import { computeModelSpan, solveDimensions, calibratePoses, computeLayerProfile, classifyLayerShape, filterMainForegroundMask } from './convert/layer-profile.js';
import { solveToIntegerGrid, analyzePartPositionSymmetry, findFreeStuds, analyzeSeamContinuity, detectCentralHole, pickHoleVerdict, generatePrescriptions } from './convert/seam-symmetry.js';
import { reconstructFromL4Layers } from './convert/l4-layers.js';
import { runVisualHullDiagnosis } from './convert/vh-diagnose.js';
import { parseDimsOverride, evaluateSolvedDimsScale } from './convert/scale-gate.js';
import { classifyAspectPose, elevationFor, pickPreferredPhoto, aggregatePhotoAspects, ORTHO_ELEVATION_DEG } from './convert/photo-aspects.js';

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
  // photoDir 非法（null / 非字符串 / 空串）不再抛 TypeError：归一化后 `dirInfo.ok === false`，
  // 所有读盘步骤整体跳过，结果里显式带 `photoDirValid: false` 与具名 warning。
  const dirInfo = normalizePhotoDir(photoDir);
  const dir = dirInfo.dir;
  const ioWarnings = dirInfo.warning ? [dirInfo.warning] : [];
  const photos = photoSet?.photos || [];

  // 1. 收集对账照片的长宽比信息
  //    机位分桶的判据与三向聚合规则都在 convert/photo-aspects.js：45°/135° 等斜视照片
  //    单独进 `obliquePhotos` 组，只有 front/side 真的没有轴向照片时才会被兜底采用，
  //    并在 `sources.<axis>.source` 里显式标注 `oblique-fallback`（详见该模块头注释）。
  const photoAspects = { sources: {} };
  const frontPhotos = [];
  const sidePhotos = [];
  const topPhotos = [];
  const obliquePhotos = [];
  // 边界合法的照片（路径没越界、file 是字符串、或自带内联像素/层网格）。
  // `calibratePoses` / L4 重建会**自行再读一遍**这些 file，所以必须先在这里把越界路径筛掉，
  // 否则「本函数不读」并不等于「整条链不读」。
  const boundarySafePhotos = photos.filter((p) => isPhotoPathSafe(dirInfo, p));

  for (const p of photos) {
    if (p.kind !== 'exterior' && p.kind !== 'top' && p.kind !== 'manual' && p.kind !== 'bottom') continue;
    if (p.state && p.state !== 'closed') continue;

    // 读盘 + 路径边界 + 抽掩膜 + 白底救援全部走 photo-io 的 fail-closed 入口：
    // 越界路径（如 `../../package.json`）在**触碰文件系统之前**就被拒，缺失文件沿用旧口径
    // 静默跳过，解码失败记具名 warning 后跳过——都不会让未捕获异常逃逸。
    const az = p.azimuth ?? 0;
    // 俯仰角兜底走 elevationFor（全仓唯一实现，详见 convert/photo-aspects.js）。
    // 抽掩膜与分类共用同一个 el，避免两套兜底各自处理 null/'' 而漂移。
    const el = elevationFor(p);
    const whiteRescue = Boolean(p.whiteRescue ?? opts.whiteRescue);
    const symmetricRescue = Boolean(p.symmetricRescue ?? opts.symmetricRescue ?? whiteRescue);
    // 走 diff.js 的照片掩膜缓存：同一张照片在 calibratePoses / scorePair 里会被反复抽掩膜，
    // 这里先抽一次，后面扫描方位角时直接命中（纯函数缓存，不改变任何数值）。
    const shot = await readPhotoMask(dirInfo, p, {
      dir: photoDir, height: 320, elevation: el, whiteRescue, symmetricRescue,
      autoRescue: opts.whiteRescue === undefined && p.whiteRescue === undefined,
    });
    if (!shot.ok) {
      if (shot.warning) ioWarnings.push(shot.warning);
      continue;
    }
    const rawMaskInfo = shot.info;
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

      // 分类只读机位（方位角/俯仰角），不掺任何掩膜结果：同一张照片的分类
      // 不因掩膜质量变化，`poseClass` 也能被下游（顶/底筛选、斜视兜底的来源说明）复用。
      // 直接传上面已算好的 `el`（它已经按 kind 兜过底），不让分类函数再做一次同样的推导——
      // 两份兜底各写一遍迟早漂移（`null`/`''` 的判定尤其容易只在一处修对）。
      item.poseClass = classifyAspectPose({ azimuth: az, elevation: el });
      if (item.poseClass === 'top' || item.poseClass === 'bottom') {
        topPhotos.push(item);
      } else if (item.poseClass === 'front') {
        frontPhotos.push(item);
      } else if (item.poseClass === 'side') {
        sidePhotos.push(item);
      } else {
        obliquePhotos.push(item);
      }
    }
  }

  // 代表照片（抽掩膜 / 选正交图用）按 photo.id/file 稳定排序取首张，与「长宽比按数值取中位数」
  // 是两个口径，详见 photo-aspects.js 的 pickPreferredPhoto。
  const pickRepresentative = (list) => pickPreferredPhoto(list, { allowOblique: true });

  const refFront = pickRepresentative(frontPhotos);
  const refSide = pickRepresentative(sidePhotos);
  const refTop = pickRepresentative(topPhotos);

  // 三向目标比例统一由 aggregatePhotoAspects 产出：front/side 缺失时才允许斜视兜底，
  // top 永不兜底；每个轴都带 source，避免「斜视量的比例」被当成正交视图的测量值。
  Object.assign(photoAspects, aggregatePhotoAspects({ frontPhotos, sidePhotos, topPhotos, obliquePhotos }));

  // 顶/底正交代表照片：按 `poseClass` 分流，不再直接读 `photo.elevation`——
  // 阈值 70 只在 ORTHO_ELEVATION_DEG 定义一次，且 kind-only 的照片（无 elevation）
  // 也能正确归位，不会因为 `elevation ?? 0` 而漏进「既不是 top 也不是 bottom」的空档。
  const bottomOrtho = pickRepresentative(topPhotos.filter((it) => it.poseClass === 'bottom'));
  const topOrtho = pickRepresentative(topPhotos.filter((it) => it.poseClass === 'top'));
  const refOrthoForXz = (bottomOrtho && !bottomOrtho.maskInfo.degraded ? bottomOrtho : null)
    || (topOrtho && !topOrtho.maskInfo.degraded ? topOrtho : null)
    || (refTop && !refTop.maskInfo.degraded ? refTop : null);

  // 1) 三向包围盒比例反解
  const dimensionSolver = solveDimensions(modelSpan, photoAspects, {
    ...opts,
    base: opts.dimsBase ?? opts.base,
    orthoMask: opts.orthoMask ?? refOrthoForXz?.maskInfo ?? null,
  });
  // 反解结果整理为可直接搭建的整数格尺寸（脚手架生成器的输入）
  const solvedDimensions = solveToIntegerGrid(dimensionSolver, photoAspects);
  if (dimensionSolver?.targets?.base) solvedDimensions.base = dimensionSolver.targets.base;
  if (dimensionSolver?.targets?.baseFallback) solvedDimensions.baseFallback = dimensionSolver.targets.baseFallback;
  if (dimensionSolver?.studPitchEstimate) solvedDimensions.studPitchEstimate = dimensionSolver.studPitchEstimate;

  // 绝对尺寸覆盖：CLI `--dims` / MCP `dims` 声明的是**最终产物尺寸**，必须同时驱动
  // 反解结果的消费方（Visual Hull 雕刻 + 脚手架计划），否则回包写 10x10x30、产物却是
  // 4x4x15（见 vh-diagnose.js 头注释里的实测证据）。`solvedDimensions` 本身保持
  // 「照片反解值」不变——它是诊断证据，不能被用户声明覆写。
  const dimsOverride = parseDimsOverride(opts.dims);

  // 量纲诊断：用「正交图凸点周期」这条独立绝对尺度锚点校验反解尺寸（只比 X/Z；
  // 锚点不可用时显式 skipped，不冒充通过）。具体判定在 scale-gate.js，facade 只留一行调用。
  const scaleDiagnosis = evaluateSolvedDimsScale({
    solvedDimensions,
    studPitchEstimate: dimensionSolver?.studPitchEstimate || null,
  });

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
  //    photoDir 非法时整体跳过：calibratePoses 需要 dir 拼照片路径，拿 null 进去只会
  //    在它内部抛错再被这里吞成一条 `{error}`——不如不调，语义更清楚。
  let poseCalibration = [];
  if (session && dirInfo.ok) {
    try {
      poseCalibration = await calibratePoses(session, model, catalog, boundarySafePhotos, dir, opts);
    } catch (e) {
      poseCalibration = [{ error: e.message }];
    }
  }

  // 3) 逐层几何宽度剖面 + 颜色分布差异
  //    refHoriz 是层带剖面唯一的水平参考掩膜，必须有值（否则 bands 全成「无剪影轮廓数据」）。
  //    front -> side -> oblique 是**有意的兜底链**：斜视现在单独成组，不显式续上会让
  //    「只有斜视照片的模型集」（如 lantern-photos-gt 的 4 张）丢掉参考掩膜。
  //    它是代表照片（按 id/file 排序取首张），不是长宽比——增删同组照片或改文件名都可能换人。
  const refHoriz = refFront || refSide || pickRepresentative(obliquePhotos);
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
  // 按 `poseClass` 分流（与入组同一口径），不再重复写 70 这个阈值。
  const pickOrtho = (list, sign) => {
    const want = sign > 0 ? 'top' : 'bottom';
    const only = list.filter((it) => it.poseClass === want);
    return pickRepresentative(only) || only[0] || null;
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
  //      「哪些顶/底」直接读 `poseClass`（与入组、pickOrtho 同一口径），不再拿 `photo.elevation`
  //      和 70 比——阈值只在 photo-aspects.js 的 ORTHO_ELEVATION_DEG 定义一次。
  const shapeOrtho = [topItem, bottomItem]
    .filter((it) => it && it.maskInfo && !it.maskInfo.degraded)
    .sort((a, b) => (a.isClipped ? 1 : 0) - (b.isClipped ? 1 : 0))[0] || null;
  const shapeOrthoMask = shapeOrtho ? shapeOrtho.maskInfo : null;
  // 该正交图的视角决定它只能代表「最顶带」还是「最底带」的截面
  const orthoBandSide = shapeOrtho
    ? (shapeOrtho.poseClass === 'top' ? 'top' : 'bottom')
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
    // 斜视照片是合法的雕刻视角（VH 只需要 ≥2 条独立视线，不要求正交）：
    // 旧口径把它们混在 frontPhotos 里一并送进去，现在必须显式带上，
    // 否则「只有斜视照片的模型集」（examples/lantern.photos.gt 的 4 张）会被判
    // collinear-views-only 而完全不雕刻。
    model, catalog, frontPhotos, sidePhotos, topPhotos, obliquePhotos,
    poseCalibration, selectedProfile, solvedDimensions,
    dims: dimsOverride,
    dimsSource: dimsOverride ? 'command-line' : 'dimensionSolver',
    opts,
  });

  let l4Layers = null;
  // L4 重建会自己按 `photoDir + photo.file` 读层图，所以同样只能喂边界内的照片：
  // 把 photoSet 换成只含 boundarySafePhotos 的浅拷贝，越界路径进不到它的解码器里。
  const safePhotoSet = boundarySafePhotos.length === photos.length ? photoSet : { ...photoSet, photos: boundarySafePhotos };
  if (dirInfo.ok && opts.l4 !== false && boundarySafePhotos.some((p) => p?.kind === 'interior' && (Number.isFinite(p.layer) || Number.isFinite(p.course) || Number.isFinite(p.yPlates)))) {
    try {
      const l4Res = await reconstructFromL4Layers({
        photoSet: safePhotoSet,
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
    ...(dimsOverride ? { dimsOverride } : {}),
    scaleDiagnosis,
    ...(opts.archetype ? { archetype: opts.archetype } : {}),
    ...(refOrthoForXz ? { bottomMaskSingleConnected: (refOrthoForXz.maskInfo?.fgComponents?.count ?? 1) === 1 } : {}),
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
    // 照片输入边界诊断（P1-3）：仅在 photoDir 非法或出现越界/不可解码照片时才**新增**字段
    // （`photoDirValid` / `ioWarnings`），合法输入的回包逐字不变，既有字段的值与顺序不动。
    ...(dirInfo.ok ? {} : { photoDirValid: false }),
    ...(ioWarnings.length ? { ioWarnings } : {}),
  };
}

// ------------------------------------------------------------------ 5) 纯照片切片剖析器（无需先有模型）
/**
 * analyzeModelLayers: 纯图像分层/颜色/尺寸切片提取（给 Tier-2 模型的第 1 步工具）
 * 对 photoset 内的照片进行垂直分层剖面切片与水平对称性检测，输出每层的相对宽度、主导粗色类与候选零件尺度。
 */
export async function analyzeModelLayers(photoDir, photoSet, opts = {}) {
  // 与 diagnoseConversion 同一套 fail-closed 边界：非法 photoDir 不抛 TypeError，越界照片不读盘。
  const dirInfo = normalizePhotoDir(photoDir);
  const ioWarnings = dirInfo.warning ? [dirInfo.warning] : [];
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

    const el = p.elevation ?? (p.kind === 'top' ? 88 : null);
    const whiteRescue = Boolean(p.whiteRescue ?? opts.whiteRescue);
    const symmetricRescue = Boolean(p.symmetricRescue ?? opts.symmetricRescue ?? whiteRescue);
    // 与 diagnoseConversion 同一套边界；`cached:false` 保持这条路径历史上不缓存的抽掩膜口径。
    const shot = await readPhotoMask(dirInfo, p, {
      dir: photoDir, height: 320, elevation: el, whiteRescue, symmetricRescue,
      autoRescue: opts.whiteRescue === undefined && p.whiteRescue === undefined, cached: false,
    });
    if (!shot.ok) {
      if (shot.warning) ioWarnings.push(shot.warning);
      continue;
    }
    let maskInfo = shot.info;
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

    // 若为俯视/仰视正交照片（|el| 达到 ORTHO_ELEVATION_DEG，即 70°），检测 4-fold 旋转对称性与象限分布。
    // 阈值从 photo-aspects.js 引入，与分类/顶底筛选共用同一个常量，不再各写一个 70。
    let topDownSymmetry = null;
    if (Math.abs(el) >= ORTHO_ELEVATION_DEG) {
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
    // 与 diagnoseConversion 同一套边界口径：仅非法 photoDir / 越界 / 不可解码照片时才新增字段。
    ...(dirInfo.ok ? {} : { photoDirValid: false }),
    ...(ioWarnings.length ? { ioWarnings } : {}),
  };
}

