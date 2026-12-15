/**
 * @fileoverview `report` 主体（总分、对账范围台账、掩膜质量记账、总体结构门禁）的纯数据组装。
 *
 * 抽出来的原因与 pose-record.js 相同：`src/core/diff.js` 是门面，行数硬预算 570 行
 * （`test/m4-optimizations.test.mjs` F22-1）。这里整段是「把已经算好的分数汇总成报告」
 * 的纯整形逻辑：不渲染、不读文件、不改任何口径。
 *
 * 两件必须守住的口径（搬走时逐字保留）：
 *   ① **降级降权 0.3 的加权均值公式一字不改**（`wOf` / `wmean`），`overall.score` 与
 *      0.6 门槛、`structuralGate` 都不动；新增字段只解释「分母里有什么」。
 *   ② **局部拆解图不进均值**：范围台账（photoScope）与 `scoreBasis` 必须能让读报告的人
 *      一眼答出「overall 由哪些视角算出、排除了哪几张、为什么」。
 */

/** 降级照片在均值里的权重由 mask-evidence 唯一给出（报告行上的 meanWeight 必须与它同源）。 */

/**
 * @param {{
 *   mode:string, lockedRoll:number|null, renderMethod:string, renderFallbackReason:string|null,
 *   yaw:number, yawInfo:object|null, roll:number, rollDiagnostics:object|null, rollSpread:object|null,
 *   structuralGate:object, photoScope:object, maskQuality:object,
 *   rows:Array, scored:Array, skipped:Array,
 *   degradedWeight:number
 * }} input
 * @returns {object} report 主体（不含 generatedAt / provenance，由调用方补齐）
 */
export function buildDiffReportBody({
  mode,
  lockedRoll = null,
  renderMethod = 'playwright',
  renderFallbackReason = null,
  yaw = 0,
  yawInfo = null,
  roll = 0,
  rollDiagnostics = null,
  rollSpread = null,
  structuralGate,
  photoScope,
  maskQuality,
  rows = [],
  scored = [],
  skipped = [],
  degradedWeight = 0.3,
} = {}) {
  // degraded 照片（椭圆保底掩膜）在总分均值中降权：其 IoU 由保底掩膜产生，不代表真实轮廓匹配
  const wOf = (r) => (r.degraded ? degradedWeight : 1);
  const wmean = (list, get) => { let s = 0, ws = 0; for (const r of list) { const w = wOf(r); s += get(r) * w; ws += w; } return ws ? s / ws : 0; };
  /** 同 wmean，但跳过 get(r) == null 的项；全部为 null 时返回 null（而不是伪装成 0 分）。
   *  用于纯诊断旁挂指标：fast 粗扫不计算时有值缺失，0 与「未计算」必须区分开。 */
  const meanOrNull = (list, get) => {
    let s = 0, ws = 0;
    for (const r of list) { const v = get(r); if (v == null) continue; const w = wOf(r); s += v * w; ws += w; }
    return ws ? s / ws : null;
  };
  const degradedPhotos = scored.filter((r) => r.degraded).map((r) => r.id);
  const isWholeModelRow = (r) => r.scope === undefined || r.scope === null || r.scope === 'whole-model';

  return {
    mode,
    ...(lockedRoll != null ? { lockedRoll } : {}),
    ...(renderMethod === 'cpu-approx' ? { render: { method: 'cpu-approx', ...(renderFallbackReason ? { fallbackReason: renderFallbackReason } : {}) } } : {}),
    ...(mode === 'joint' ? { yawDelta: yaw, ...(yawInfo ? { yawDiagnostics: yawInfo } : {}), rollDelta: roll, ...(rollDiagnostics ? { rollDiagnostics } : {}), ...(rollSpread && rollSpread.disagree ? { rollDisagreement: rollSpread } : {}) } : {}),
    structuralGate,
    photoScope,
    photos: rows,
    skipped,
    overall: {
      meanIoU: wmean(scored, (r) => r.silhouetteIoU),
      meanPositionSim: wmean(scored, (r) => r.positionSim ?? r.silhouetteIoU),
      meanPeripheralIoU: wmean(scored, (r) => r.peripheralIoU ?? r.silhouetteIoU),
      meanColorSim: wmean(scored, (r) => r.colorSim),
      meanStructureSim: wmean(scored, (r) => r.structureSim), score: wmean(scored, (r) => r.score),
      // 砖缝/纹理梯度相似度均值：纯诊断旁挂指标（不参与 score / structuralGate，
      // 也不影响退出码判定）。null 表示全部视角都未计算（例如只有 fast 粗扫）。
      meanInternalEdgeSim: meanOrNull(scored, (r) => r.internalEdgeSim),
      minPhotoScore: structuralGate.minPhotoScore,
      structuralGatePassed: structuralGate.passed,
      ...(degradedPhotos.length ? { degradedPhotos, note: `degraded 照片（椭圆保底掩膜）均值降权 ${degradedWeight}` } : {}),
      // 加权可复算：哪些视角进了均值、各自权重多少、有没有局部拆解图被排除
      // （口径未改：score 仍是同一条 wmean 公式；这里只把「分母里有什么」写清楚）
      scoreBasis: {
        scoredPhotos: scored.length,
        wholeModelViews: scored.filter(isWholeModelRow).length,
        partialViews: scored.filter((r) => r.scope === 'partial').length,
        degradedPhotos: degradedPhotos.length,
        degradedWeight,
        excludedPartialViews: photoScope?.excludedPartial?.length ?? 0,
        note: (photoScope?.excludedPartial?.length ?? 0)
          ? `overall.score 只由 ${scored.length} 张参与打分照片的加权均值算出（degraded 权重 ${degradedWeight}）；`
            + `${photoScope.excludedPartial.length} 张局部拆解/特写图按默认范围排除（见 photoScope.excludedPartial），未进入均值`
          : `overall.score 由 ${scored.length} 张照片的加权均值算出（degraded 权重 ${degradedWeight}），无局部视角被排除`,
      },
      maskQuality,
    },
  };
}
