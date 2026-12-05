/**
 * @fileoverview 纯照片模式的诊断入口（CLI / MCP / 会话共用）。
 *
 * 从 `photo-convert.js` 抽出：facade 有 550 行预算（test/m4-optimizations.test.mjs F22-1），
 * 而「基准建设 + aspectXY 自洽 + 绝对尺寸贯通」这块逻辑（约 75 行）与诊断主流程可分离，
 * 抽成子模块既不改变行为，也不需要放宽预算。
 *
 * 依赖方向：本模块 → photo-convert.js（diagnoseConversion）、scaffold-plan.js（基准构建）。
 * photo-convert 不反向依赖本模块，因此没有循环导入。
 */

import { diagnoseConversion } from '../photo-convert.js';
import { buildBaselineModel, baselinePlates } from './scaffold-plan.js';

/**
 * diagnosePhotoOnly：纯照片模式的统一入口（基准建设 + 绝对尺寸贯通）。
 *
 * 为什么必须共用：CLI 与 MCP 曾经各自拼基准参数，MCP 硬编码 `{w:8,d:8,plates:15}`，
 * 于是同一组照片在两个入口能得到不同尺度。这里把三件事收敛到一处：
 *   1. 基准按 `aspectXY` 自洽（plates = round(w/aspectXY×2.5)），不再凭经验写死 15；
 *   2. 若反解实际走 `yPlates`（绝对尺度就靠基准高度），先跑一遍拿到实测 targetXY，
 *      再用它重建基准重跑 —— 否则基准比例会把整机尺度带偏（实测灯笼 3.9×4.84×15 vs 实物 10×10×36）；
 *   3. `dims`（用户声明的绝对尺寸）直通 `diagnoseConversion`，让 Visual Hull 雕刻就用它。
 *
 * 返回 `baseline` 字段记录实际用了什么（含是否 repass 及其原因），便于回包与断言。
 */
export async function diagnosePhotoOnly({
  catalog,
  photoSet,
  photoDir,
  baseWidth = 8,
  baseDepth = null,
  baseHeight = null,
  aspectXY = null,
  dims = null,
  diagnose = {},
  deriveAspect = true,
} = {}) {
  const w = Math.max(2, Math.round(Number(baseWidth ?? 8)));
  const d = Math.max(2, Math.round(Number(baseDepth ?? w)));
  const explicitAspect = Number.isFinite(Number(aspectXY)) && Number(aspectXY) > 0 ? Number(aspectXY) : null;
  let aspectUsed = explicitAspect;
  const build = (aspect) => buildBaselineModel(catalog, {
    w,
    d,
    ...(baseHeight != null ? { plates: baseHeight } : {}),
    ...(aspect != null ? { aspectXY: aspect } : {}),
  });
  const run = () => diagnoseConversion(build(aspectUsed), catalog, photoSet, photoDir, {
    ...diagnose,
    noRender: true,
    ...(dims ? { dims } : {}),
  });

  let diag = await run();
  let repass = null;
  if (deriveAspect && !dims && aspectUsed == null && baseHeight == null) {
    const solver = diag.dimensionSolver;
    const photoAspectXY = solver?.aspectRatios?.target?.xy;
    const firstPlates = baselinePlates({ w, aspectXY: null, plates: null });
    const firstImpliedAspect = w / (firstPlates / 2.5);
    if (solver?.targets?.base === 'yPlates' && Number.isFinite(photoAspectXY) && photoAspectXY > 0
      && Math.abs(firstImpliedAspect / photoAspectXY - 1) > 0.05) {
      aspectUsed = +Number(photoAspectXY).toFixed(4);
      diag = await run();
      repass = {
        reason: 'baseline-aspect-vs-photo-targetXY',
        firstPlates,
        firstImpliedAspect: +firstImpliedAspect.toFixed(4),
        photoAspectXY: aspectUsed,
        secondPlates: baselinePlates({ w, aspectXY: aspectUsed, plates: null }),
      };
    }
  }

  // 基准模型自身是完美对称的，不能拿它的对称诊断当实拍结论。
  diag.symmetryDiagnosis = null;
  const baseline = {
    w,
    d,
    plates: baselinePlates({ w, aspectXY: aspectUsed, plates: baseHeight }),
    ...(aspectUsed != null ? { aspectXY: +Number(aspectUsed).toFixed(4) } : {}),
    ...(repass ? { repass } : {}),
  };
  diag.baseline = baseline;
  return { diag, baseline, repass };
}
