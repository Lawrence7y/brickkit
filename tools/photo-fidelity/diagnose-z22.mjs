/**
 * 诊断：黄灰小飞船为什么被生成为 22 格长。
 *
 * 复刻 CLI 纯照片默认入口的每一步（基准模型 → diagnoseConversion → solveDimensions →
 * solveToIntegerGrid → planScaffold），把**真实数字**逐项打印，并给出代入数字的算式。
 * 只读，不写生产代码；输出写到 out/photo-fidelity/round3/。
 */
import fs from 'node:fs';
import path from 'node:path';
import { mergeCatalogParts, partBoxes } from '../../src/core/core.js';
import { diagnoseConversion } from '../../src/core/photo-convert.js';
import { buildBaselineModel, planScaffold } from '../../src/core/convert/scaffold-plan.js';
import { solveToIntegerGrid } from '../../src/core/convert/seam-symmetry.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);

const photosFile = argOf('photos', 'out/photo-fidelity/baseline-local/photos.verified.json');
const photoDir = argOf('dir', 'D:\\bingdown\\黄灰小飞船');
const outFile = argOf('out', 'out/photo-fidelity/round3/z22-diagnosis.json');
const modelFile = argOf('model', null);   // 可选：用于量最终真实包围盒
const dimsBase = argOf('dims-base', null); // 可选：'auto' 时复刻当前纯照片默认路径

const readJSON = (f) => JSON.parse(fs.readFileSync(path.resolve(ROOT, f), 'utf8'));
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts || {}, readJSON('catalog/parts.json').parts || {}),
  colors: readJSON('catalog/colors.json').colors || {},
};
const photoSet = readJSON(photosFile);

// ---- 1) 纯照片基准（与 CLI 默认一致：base-width/depth 8、base-height 15）----
const BASE = { w: 8, d: 8, plates: 15 };
const baseline = buildBaselineModel(CAT, { w: BASE.w, d: BASE.d, plates: BASE.plates });
const baselineSpan = (() => {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of baseline.parts) {
    const def = CAT.parts[p.part]; if (!def) continue;
    let boxes; try { boxes = partBoxes(p, def); } catch { continue; }
    for (const b of boxes) {
      x0 = Math.min(x0, b.x0); x1 = Math.max(x1, b.x1);
      y0 = Math.min(y0, b.y0); y1 = Math.max(y1, b.y1);
      z0 = Math.min(z0, b.z0); z1 = Math.max(z1, b.z1);
    }
  }
  return { x0, x1, z0, z1, y0, y1, xStuds: x1 - x0, zStuds: z1 - z0, yPlates: y1 - y0, yStuds: (y1 - y0) / 2.5 };
})();

// ---- 2) 诊断（与 CLI 同参：noRender: true，纯照片模式）----
const diag = await diagnoseConversion(baseline, CAT, photoSet, photoDir, { bands: 5, noRender: true, ...(dimsBase ? { dimsBase } : {}) });
diag.symmetryDiagnosis = null;

const ds = diag.dimensionSolver || {};
const solved = diag.solvedDimensions || solveToIntegerGrid(ds, ds.aspectRatios || {});
const plan = planScaffold(diag, { name: 'diag', dims: null });

// ---- 3) 每张照片的机位/前景框/长宽比/掩膜质量（复刻 diagnoseConversion 的分组）----
const photoRows = [];
for (const p of photoSet.photos) {
  const src = (ds.aspectRatios?.sources || {});
  const usedAs = Object.entries(src).filter(([, v]) => v && v.photoId === p.id).map(([k]) => k);
  photoRows.push({
    id: p.id, kind: p.kind, azimuth: p.azimuth, elevation: p.elevation ?? 0, roll: p.roll ?? 0,
    subject: p.subject ?? null,
    usedAs: usedAs.length ? usedAs : null,
  });
}

// ---- 4) 最终模型真实包围盒（可选）----
let finalBBox = null;
if (modelFile && fs.existsSync(path.resolve(ROOT, modelFile))) {
  const m = readJSON(modelFile);
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of m.parts) {
    const def = CAT.parts[p.part]; if (!def) continue;
    let boxes; try { boxes = partBoxes(p, def); } catch { continue; }
    for (const b of boxes) {
      x0 = Math.min(x0, b.x0); x1 = Math.max(x1, b.x1);
      y0 = Math.min(y0, b.y0); y1 = Math.max(y1, b.y1);
      z0 = Math.min(z0, b.z0); z1 = Math.max(z1, b.z1);
    }
  }
  finalBBox = {
    x0, x1, z0, z1, y0, y1,
    xStuds: +(x1 - x0).toFixed(2), zStuds: +(z1 - z0).toFixed(2), yPlates: +(y1 - y0).toFixed(2),
    note: '这是含机头/尾喷等外挑件的真实几何包围盒，与"规划龙骨长度"可能不同',
  };
}

// ---- 5) 代入数字的算式 ----
const targets = ds.targets || {};
const yStuds = baselineSpan.yStuds;
const tZY = ds.aspectRatios?.target?.zy ?? null;
const tXY = ds.aspectRatios?.target?.xy ?? null;
const tXZ = ds.aspectRatios?.target?.xz ?? null;
// 每张照片的机位俯角（用于把"纵深投影到画面高度"这一项显式化）
const photoAspectsElevations = Object.fromEntries(
  (photoSet.photos || []).map((p) => [p.id, p.elevation ?? 0]),
);
const equation = {
  base: targets.base,
  yPlatesFromBaseHeight: BASE.plates,
  platesPerStud: 2.5,
  yStuds: +yStuds.toFixed(3),
  targetZY: tZY,
  targetXY: tXY,
  targetXZ: tXZ,
  Z_float: tZY != null ? +(yStuds * tZY).toFixed(3) : null,
  X_float: tXY != null ? +(yStuds * tXY).toFixed(3) : null,
  Y_float: targets.targetYPlates,
  Z_from: 'targetZStuds = yStuds × targetZY',
  X_from: 'targetXStuds = yStuds × targetXY',
  // 算式必须随实际命中分支生成，否则在 auto/xz 分支下会打出「yPlates 式」的假算式
  // （实测踩到：auto 命中 xz 后，旧代码仍输出 6×3.622=21.73 → 取整 15，自相矛盾）。
  line: targets.base === 'xz'
    ? `X = 正交图 ${ds.studPitchEstimate?.bw ?? '?'}px ÷ 周期 ${ds.studPitchEstimate?.pitchXPx ?? '?'}px = ${solved.xStuds} 格；`
      + `Z = ${ds.studPitchEstimate?.bh ?? '?'}px ÷ ${ds.studPitchEstimate?.pitchZPx ?? '?'}px = ${solved.zStuds} 格（凸点周期定尺度）`
    : (tZY != null
      ? `Z = (15 片 ÷ 2.5 片/格) × ${tZY} = ${yStuds} × ${tZY} = ${(yStuds * tZY).toFixed(2)} → 取整 ${solved.zStuds} 格`
      : 'targetZY 缺失，Z 走了其它分支'),
  lineX: targets.base === 'xz'
    ? `X 同上（凸点周期路径）；Y = ${targets.targetYPlates} 片 由 XY 式：X ÷ ${tXY} × 2.5 = ${tXY != null ? (solved.xStuds / tXY * 2.5).toFixed(2) : '?'}`
    : (tXY != null
      ? `X = (15 ÷ 2.5) × ${tXY} = ${(yStuds * tXY).toFixed(2)} → 取整 ${solved.xStuds} 格`
      : 'targetXY 缺失'),
  // 两条高度算式（无论命中哪个分支都给出，便于比较）
  yFromXY: tXY != null && tXY > 0 ? +(solved.xStuds / tXY * 2.5).toFixed(3) : null,
  yFromZY: tZY != null && tZY > 0 ? +(solved.zStuds / tZY * 2.5).toFixed(3) : null,
  yFormulaXY: tXY != null && tXY > 0 ? `Y = X ÷ targetXY × 2.5 = ${solved.xStuds} ÷ ${tXY} × 2.5 = ${(solved.xStuds / tXY * 2.5).toFixed(2)}` : null,
  yFormulaZY: tZY != null && tZY > 0 ? `Y = Z ÷ targetZY × 2.5 = ${solved.zStuds} ÷ ${tZY} × 2.5 = ${(solved.zStuds / tZY * 2.5).toFixed(2)}` : null,
  yPriority: '源码在两项比例均可用时优先 XY（layer-profile.js: xz 分支 if(targetXY) … else if(targetZY)）',
  // 俯角修正：手持略俯视时纵深会投影到画面高度，包围盒高度 ≠ 实物高度
  elevations: photoAspectsElevations,
  pitchCorrected: {
    backView: tXY != null && tXY > 0 ? {
      elevationDeg: photoAspectsElevations.back_180 ?? null,
      yPlates: +((((solved.xStuds / tXY) - solved.zStuds * Math.sin((photoAspectsElevations.back_180 ?? 0) * Math.PI / 180)) / Math.cos((photoAspectsElevations.back_180 ?? 0) * Math.PI / 180)) * 2.5).toFixed(2),
      formula: 'Y = (X/aspectXY − Z·sinθ) / cosθ × 2.5',
    } : null,
    sideView: tZY != null && tZY > 0 ? {
      elevationDeg: photoAspectsElevations.right_90 ?? null,
      yPlates: +((((solved.zStuds * Math.cos((photoAspectsElevations.right_90 ?? 0) * Math.PI / 180) / tZY) - solved.xStuds * Math.sin((photoAspectsElevations.right_90 ?? 0) * Math.PI / 180)) / Math.cos((photoAspectsElevations.right_90 ?? 0) * Math.PI / 180)) * 2.5).toFixed(2),
      formula: 'Y = (Z·cosθ/aspectZY − X·sinθ) / cosθ × 2.5',
    } : null,
  },
  // 让两式同时成立的 θ（若 sinθ>1 则说明两视界无法由俯角调和）
  reconcileSinTheta: (tXY != null && tXY > 0 && tZY != null && tZY > 0)
    ? +((solved.xStuds / tXY - solved.zStuds * Math.cos((photoAspectsElevations.right_90 ?? 0) * Math.PI / 180) / tZY)
      / (solved.zStuds - solved.xStuds * Math.cos((photoAspectsElevations.back_180 ?? 0) * Math.PI / 180))).toFixed(4)
    : null,
};

const report = {
  inputs: {
    photosFile, photoDir,
    baseWidth: BASE.w, baseDepth: BASE.d, baseHeightSource: 'CLI 默认值（--base-height 未显式传入，默认 15 片）',
    baseHeightPlates: BASE.plates,
  },
  baselineModel: baselineSpan,
  photoAspects: ds.aspectRatios || null,
  photoAspectSources: ds.aspectRatios?.sources || null,
  photos: photoRows,
  dimensions: {
    solveBranch: targets.base,
    baseFallback: targets.baseFallback ?? null,
    studPitchEstimate: ds.studPitchEstimate ?? null,
    floatTargets: {
      xStuds: targets.targetXStuds, zStuds: targets.targetZStuds, yPlates: targets.targetYPlates,
      deltaXStuds: targets.deltaXStuds, deltaZStuds: targets.deltaZStuds, deltaYPlates: targets.deltaYPlates,
    },
    solvedInteger: solved,
    planned: plan.dims,
    planSource: plan.dimsSource,
    plannedKeelLength: plan.fuselage ? {
      keelW: plan.fuselage.keelW, keelX0: plan.fuselage.keelX0,
      bellyW: plan.fuselage.bellyW, bellyX0: plan.fuselage.bellyX0,
      zSpan: plan.dims.zStuds,
      note: '规划龙骨/机腹沿 z 方向铺满 0..zStuds',
    } : null,
  },
  equation,
  finalBBox,
  wing: plan.fuselage?.wings ?? null,
};
fs.mkdirSync(path.dirname(path.resolve(ROOT, outFile)), { recursive: true });
fs.writeFileSync(path.resolve(ROOT, outFile), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
