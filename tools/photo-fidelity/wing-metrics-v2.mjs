#!/usr/bin/env node
/**
 * 主翼局部误差量尺 v2（固定标尺投影 + 可见翼面）。
 *
 * **只给评分端使用**：唯一读取 `--annotation` 的地方。
 * 生产选件路径（src/core/convert/wing-evidence.js）不 import 本文件，也不读标注。
 *
 * 与 v1（tools/photo-fidelity/wing-metrics.mjs）的区别 —— 三个已复现的缺陷：
 *  ① v1 把每个候选模型自身的整机 x/z 跨度分别线性拉伸到照片前景包围盒，
 *     于是「翼件最外坐标」必然落在包围盒边缘，翼尖横向误差被结构性压到接近 0。
 *     v2 的尺度只来自照片凸点阵列间距（px/stud），方向来自阵列方向，原点来自机头；
 *     三者一旦冻结，整机长度/翼展/机尾长度变化都不会重新缩放主翼读数。
 *  ② v1 用 `module === 'wings'` 选件，把 40 块纵向锁片当成翼面（且不看遮挡）；
 *     v2 用真实零件几何 + 俯视遮挡关系取「可见顶面」，与模块名无关。
 *  ③ v1 只报一个 IoU；v2 同时报可见翼形 IoU、多覆盖面积、漏覆盖面积（单位：格²）。
 *
 * 度量口径：
 *  · 关键点规则（照片与模型共用，见 `POINT_RULES`）：
 *      翼根中点 = 可见翼面与机身交界处的两个端点连线的中点；
 *      翼尖     = 可见翼面最外侧端边的中点（平端；同时报该端边两个角点）。
 *  · 误差分解：纵向（沿机身轴，+ 表示偏机头）、横向（沿翼展，+ 表示偏外）、总距离。
 *  · 缺测：锚点缺失/翼根被遮挡时返回 `insufficient-evidence`，**不**把缺测当 0。
 *
 * 用法：
 *   node tools/photo-fidelity/wing-metrics-v2.mjs --annotation <anno.json> --model <m.brick.json> \
 *     --photos <photos.json> --dir <照片目录> [--model-label X] [--calib <calib.json>] \
 *     [--out metrics.json] [--overlay out.png] [--pretty]
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { mergeCatalogParts, partBoxes } from '../../src/core/core.js';
import { extractPhotoMask } from '../../src/core/diff.js';
import { estimateLatticeAutocorr, latticeResiduals } from './lib/lattice.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);

const annoFile = argOf('annotation');
const modelFile = argOf('model');
const photosFile = argOf('photos');
const photoDir = argOf('dir');
if (!annoFile || !modelFile || !photosFile || !photoDir) {
  console.error('用法：node tools/photo-fidelity/wing-metrics-v2.mjs --annotation <anno.json> --model <m.json> --photos <p.json> --dir <dir>');
  process.exit(2);
}
const label = String(argOf('model-label', 'model'));
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

const CAT = {
  parts: mergeCatalogParts(readJSON(path.join(ROOT, 'catalog/parts-ldraw.json')).parts, readJSON(path.join(ROOT, 'catalog/parts.json')).parts),
  colors: readJSON(path.join(ROOT, 'catalog/colors.json')).colors,
};
const anno = readJSON(annoFile);
const model = readJSON(modelFile);
const photoSet = readJSON(photosFile);
const basePhoto = photoSet.photos.find((p) => p.id === anno.photoId);
if (!basePhoto) { console.error(`标注 photoId=${anno.photoId} 不在清单里`); process.exit(2); }
const photoFile = path.isAbsolute(basePhoto.file) ? basePhoto.file : path.join(photoDir, basePhoto.file);
const decoded = await (async () => {
  const { data, info } = await sharp(photoFile).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { rgba: data, width: info.width, height: info.height };
})();

/**
 * 关键点取点规则（照片与模型共用；写进输出便于复核）。
 */
const POINT_RULES = {
  rootMid: '可见翼面与机身交界（翼根接缝线）两个端点的连线中点',
  tip: '可见翼面最外侧端边（平端）的中点；同时报告该端边两个角点',
  lateralSign: '+ 表示远离机身中线（偏外），− 表示偏内',
  longitudinalSign: '+ 表示偏向机头，− 表示偏向机尾',
  units: '格（stud），1 格 = 1 个凸点间距',
};

// ---------------------------------------------------------------- 1) 标定（与模型无关）
const calibFile = argOf('calib');
let calibration;
if (calibFile && fs.existsSync(calibFile)) {
  calibration = { ...readJSON(calibFile), source: 'provided-calibration' };
} else {
  const region = anno.calibrationRegion || { x0: 700, y0: 600, x1: 1000, y1: 730 };
  const lat = estimateLatticeAutocorr(decoded, region, {});
  if (!lat.ok) {
    console.log(JSON.stringify({ ok: false, reason: 'calibration-failed', detail: lat }));
    process.exit(3);
  }
  // 凸点中心候选点（仅用于给出「吸附残差」，不参与尺度/方向的决定）
  const studProbe = anno.studProbe || [];
  const origin = anno.axis?.noseTipPx;
  // 机头是唯一的原点锚点：缺失时必须报「证据不足」，不得回退到任何默认值
  // （否则整机会被静默地平移，误差读数全是假的）。
  if (!Array.isArray(origin) || origin.length !== 2) {
    console.log(JSON.stringify({
      ok: false,
      reason: 'insufficient-evidence',
      detail: '标注缺少 axis.noseTipPx（机头锚点）：无法确定投影原点',
      calibration: { source: 'photo-stud-lattice', attemptedRegion: region, lattice: lat },
    }));
    process.exit(0);
  }
  const U = { x: lat.pitchU * Math.cos(lat.angleRad), y: lat.pitchU * Math.sin(lat.angleRad) };
  const V = { x: -lat.pitchV * Math.sin(lat.angleRad), y: lat.pitchV * Math.cos(lat.angleRad) };
  const residuals = studProbe.length ? latticeResiduals(studProbe, { origin, U, V }) : null;
  calibration = {
    source: 'photo-stud-lattice',
    pxPerStudU: lat.pitchU,
    pxPerStudV: lat.pitchV,
    pxPerStud: +((lat.pitchU + lat.pitchV) / 2).toFixed(2),
    angleDeg: lat.angleDeg,
    angleRad: lat.angleRad,
    originPx: origin,
    region,
    peakContrast: lat.peakContrast,
    studSnapResidual: residuals ? { rmsPx: residuals.rmsPx, maxPx: residuals.maxPx, count: residuals.rows.length } : null,
    uncertainty: {
      readingPx: Number(anno.readingErrorPx ?? 5),
      pxPerStudSpread: +Math.abs(lat.pitchU - lat.pitchV).toFixed(2),
      angleDeg: 1.0,
      note: '读数 ±readingPx、格距两轴差、方向扫描 1° 步长，三者合成 1σ 尺度不确定度',
    },
  };
  calibration.uncertaintyPx = Math.hypot(calibration.uncertainty.readingPx * 2, calibration.uncertainty.pxPerStudSpread / 2);
  calibration.uncertaintyStuds = +(calibration.uncertaintyPx / calibration.pxPerStud).toFixed(3);
}

// ---------------------------------------------------------------- 2) 模型自身坐标系
const modelSpan = (() => {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const p of model.parts) {
    const def = CAT.parts[p.part]; if (!def) continue;
    let boxes; try { boxes = partBoxes(p, def); } catch { continue; }
    for (const b of boxes) {
      if (b.x0 < x0) x0 = b.x0; if (b.x1 > x1) x1 = b.x1;
      if (b.z0 < z0) z0 = b.z0; if (b.z1 > z1) z1 = b.z1;
    }
  }
  return { x0, x1, z0, z1, X: x1 - x0, Z: z1 - z0 };
})();

// 相似变换：模型 (x,z) → 照片像素。scale 来自凸点、角度来自凸点阵、原点来自机头。
const pxPerStud = calibration.pxPerStud;
const th = calibration.angleRad;
const modelNoseZ = modelSpan.z1;
const toPx = (mx, mz) => {
  // 机身纵向：模型 z 越大越靠机头；照片中机头在左（+z → −屏幕x）
  const along = (modelNoseZ - mz) * pxPerStud;      // 距机头沿轴距离（像素）
  const lat = (mx - modelCenterX) * pxPerStud;      // 距中线横向距离（像素，+ 向下）
  const c = Math.cos(th), s = Math.sin(th);
  const ox = calibration.originPx[0], oy = calibration.originPx[1];
  return [
    ox + along * c - lat * s,
    oy + along * s + lat * c,
  ];
};

// ---------------------------------------------------------------- 3) 可见顶面（遮挡）
// 每格 4×4 子格；每个子格取「覆盖它的零件里顶面最高者」 = 俯视可见零件。
const SUB = 4;
const cellMap = new Map();   // "gx,gz" -> { part, partId, y1 }
for (const p of model.parts) {
  const def = CAT.parts[p.part]; if (!def) continue;
  let boxes; try { boxes = partBoxes(p, def); } catch { continue; }
  for (const b of boxes) {
    const gx0 = Math.floor(b.x0 * SUB), gx1 = Math.ceil(b.x1 * SUB);
    const gz0 = Math.floor(b.z0 * SUB), gz1 = Math.ceil(b.z1 * SUB);
    for (let gz = gz0; gz < gz1; gz++) {
      for (let gx = gx0; gx < gx1; gx++) {
        // 子格中心是否真的落在该盒内（避免斜面/三角形外框被整块填满）
        const cx = (gx + 0.5) / SUB, cz = (gz + 0.5) / SUB;
        if (cx < b.x0 || cx > b.x1 || cz < b.z0 || cz > b.z1) continue;
        const key = gx + ',' + gz;
        const prev = cellMap.get(key);
        if (!prev || b.y1 > prev.y1) cellMap.set(key, { part: p.part, partId: p.id, y1: b.y1, x: cx, z: cz });
      }
    }
  }
}

// 模型中线：**可见顶面的面积加权中位数**。
// 机身沿全长连续可见，机翼只占局部长度 ⇒ 中位数落在机身上；单侧翼外移几乎不移动它。
// （旧尝试用「零件中心 x 的密度峰值」，实测把中线错定到 x=5，导致翼面分类左右严重不对称。）
const modelCenterX = (() => {
  const xs = [];
  for (const c of cellMap.values()) xs.push(c.x);
  if (!xs.length) return modelSpan.x0 + modelSpan.X / 2;
  xs.sort((a, b) => a - b);
  return xs[Math.floor(xs.length / 2)];
})();

// 机身半宽：横向分箱后，看「该 |x−中线| 位置沿机身纵向的覆盖比例」。
// 机身段沿全长都有覆盖（比例≈1），翼段只在局部长度有覆盖（比例低）。
const bodyHalfX = (() => {
  const bins = new Map();
  let zMin = Infinity, zMax = -Infinity;
  for (const c of cellMap.values()) { if (c.z < zMin) zMin = c.z; if (c.z > zMax) zMax = c.z; }
  const zLen = Math.max(0.5, zMax - zMin);
  const step = 0.25;
  for (const c of cellMap.values()) {
    const d = Math.abs(c.x - modelCenterX);
    const key = Math.floor(d / step);
    if (!bins.has(key)) bins.set(key, new Set());
    bins.get(key).add(Math.round(c.z * 4));
  }
  let half = 0.5;
  const detail = [];
  for (const [key, zs] of [...bins.entries()].sort((a, b) => a[0] - b[0])) {
    const coverage = (zs.size * 0.25) / zLen;   // 该横向带覆盖了多长的机身
    detail.push({ bandFrom: +(key * step).toFixed(2), bandTo: +((key + 1) * step).toFixed(2), coverage: +coverage.toFixed(2) });
    if (coverage >= 0.5) half = (key + 1) * step;
    else break;                                  // 一旦断开就不再往外扩
  }
  return half;
})();

// 机身带：由模型自身「沿全长连续覆盖」的横向范围决定（与模块名无关）
const isWingCell = (cell) => Math.abs(cell.x - modelCenterX) > bodyHalfX + 0.01;

// 可见翼面按侧分组
const visible = { '-x': [], '+x': [] };
for (const [key, cell] of cellMap) {
  if (!isWingCell(cell)) continue;
  const side = cell.x < modelCenterX ? '-x' : '+x';
  visible[side].push(cell);
}

/** 由可见翼面提取关键点（按 POINT_RULES） */
function wingKeyPoints(cells, side) {
  if (!cells.length) return { ok: false, reason: 'no-visible-wing' };
  const xs = cells.map((c) => c.x), zs = cells.map((c) => c.z);
  const xIn = side === '-x' ? Math.max(...xs) : Math.min(...xs);   // 靠机身一侧
  const xOut = side === '-x' ? Math.min(...xs) : Math.max(...xs);  // 翼尖一侧
  // 翼根接缝：xIn 附近 0.25 格内的可见翼面，其沿轴（z）两端
  const rootCells = cells.filter((c) => Math.abs(c.x - xIn) <= 0.3);
  const rz = rootCells.map((c) => c.z);
  const rootZ0 = Math.min(...rz), rootZ1 = Math.max(...rz);
  // 翼尖端边：xOut 附近 0.25 格内的沿轴两端
  const tipCells = cells.filter((c) => Math.abs(c.x - xOut) <= 0.3);
  const tz = tipCells.map((c) => c.z);
  const tipZ0 = Math.min(...tz), tipZ1 = Math.max(...tz);
  return {
    ok: true,
    rootMidModel: [xIn, (rootZ0 + rootZ1) / 2],
    tipModel: [xOut, (tipZ0 + tipZ1) / 2],
    tipCornersModel: [[xOut, tipZ0], [xOut, tipZ1]],
    rootChordStuds: +(rootZ1 - rootZ0).toFixed(2),
    tipChordStuds: +(tipZ1 - tipZ0).toFixed(2),
    spanStuds: +Math.abs(xOut - xIn).toFixed(2),
    outboardFromCenter: +Math.abs(xOut - modelCenterX).toFixed(2),
    cellCount: cells.length,
  };
}

// ---------------------------------------------------------------- 4) 照片侧：标注 & 掩膜
const maskInfo = await extractPhotoMask(fs.readFileSync(photoFile), {
  subject: basePhoto.subject ?? null, foregroundMask: basePhoto.foregroundMask ?? null, dir: photoDir,
  ...(anno.whiteRescue ? { whiteRescue: true, symmetricRescue: true } : {}),
});
const kx = (basePhoto.width || maskInfo.w) / maskInfo.w;
const ky = (basePhoto.height || maskInfo.h) / maskInfo.h;

// 轴系（照片）：机头→机尾方向，横向正方向
const nose = anno.axis?.noseTipPx;
const tail = anno.axis?.tailPx;
const axisVec = (tail && nose) ? { x: tail[0] - nose[0], y: tail[1] - nose[1] } : { x: 1, y: 0 };
const axisLen = Math.hypot(axisVec.x, axisVec.y) || 1;
const axisU = { x: axisVec.x / axisLen, y: axisVec.y / axisLen };       // 指向机尾
const axisN = { x: -axisU.y, y: axisU.x };                              // 横向（法向）

/** 照片点 → 以机头为原点的 (沿轴, 横向) 坐标，单位 px */
const toAxisCoords = (p) => {
  const dx = p[0] - nose[0], dy = p[1] - nose[1];
  return { along: dx * axisU.x + dy * axisU.y, lat: dx * axisN.x + dy * axisN.y };
};
/** (沿轴, 横向) px → 照片像素 */
const fromAxisCoords = (a, l) => [nose[0] + a * axisU.x + l * axisN.x, nose[1] + a * axisU.y + l * axisN.y];

// ---------------------------------------------------------------- 5) 逐侧误差
const rows = [];
const sidesOut = {};
const TOL = { studsOneGrid: 1.0, pendingBandStuds: null };
// 冻结容差：测量不确定度（标定 + 重复标注）× 2 作为「显著」门槛
const significantStuds = +(2 * (calibration.uncertaintyStuds + (Number(anno.readingErrorPx ?? 5) / pxPerStud))).toFixed(2);
TOL.significantStuds = significantStuds;

for (const side of ['-x', '+x']) {
  const a = anno.sides?.[side];
  const cells = visible[side];
  const kp = wingKeyPoints(cells, side);
  if (!a) { sidesOut[side] = { ok: false, reason: 'no-annotation' }; continue; }
  if (!kp.ok) { sidesOut[side] = { ok: false, reason: 'no-visible-wing', note: '该侧翼面完全不可见或该模型没有翼件' }; continue; }

  // 照片侧关键点：标注直接给出（rootFront/rootBack 的中点为 rootMid；tip 为端边中点）
  const annoRoot = a.rootMid ?? (a.rootFront && a.rootBack
    ? [(a.rootFront[0] + a.rootBack[0]) / 2, (a.rootFront[1] + a.rootBack[1]) / 2] : null);
  const annoTip = a.tip ?? null;
  // 模型侧关键点：经固定相似变换投到照片像素
  const modelRootPx = toPx(kp.rootMidModel[0], kp.rootMidModel[1]);
  const modelTipPx = toPx(kp.tipModel[0], kp.tipModel[1]);

  const decompose = (annoPt, modelPt, side) => {
    if (!annoPt || !modelPt) return null;
    const ca = toAxisCoords(annoPt), cm = toAxisCoords(modelPt);
    const dAlongPx = cm.along - ca.along;
    let dLatPx = cm.lat - ca.lat;
    // 横向统一成「向外为正」：照片法向 axisN 固定指向一个方向，
    // 而 −x 侧的「向外」与它相反 ⇒ 该侧取反，否则报告里的「偏内/偏外」会写反。
    const outSign = side === '-x' ? -1 : 1;
    dLatPx *= outSign;
    return {
      longitudinalStuds: +(dAlongPx / pxPerStud).toFixed(2),   // + 偏机尾（axisU 指向机尾）
      lateralStuds: +(dLatPx / pxPerStud).toFixed(2),           // + 偏外
      totalStuds: +(Math.hypot(dAlongPx, dLatPx) / pxPerStud).toFixed(2),
    };
  };
  const rootErr = decompose(annoRoot, modelRootPx, side);
  const tipErr = decompose(annoTip, modelTipPx, side);

  // 方向描述（把符号翻成中文，便于直接读）
  const describe = (e) => {
    if (!e) return '缺测';
    const parts = [];
    if (Math.abs(e.longitudinalStuds) >= 0.05) parts.push(e.longitudinalStuds > 0 ? '偏机尾' : '偏机头');
    if (Math.abs(e.lateralStuds) >= 0.05) parts.push(e.lateralStuds > 0 ? '偏外' : '偏内');
    return parts.length ? `${parts.join('+')} ${e.totalStuds} 格` : '几乎重合';
  };

  sidesOut[side] = {
    ok: true,
    rootChordStuds: kp.rootChordStuds,
    tipChordStuds: kp.tipChordStuds,
    spanStuds: kp.spanStuds,
    visibleCells: kp.cellCount,
    rootMid: { annotationPx: annoRoot, modelPx: modelRootPx, error: rootErr, direction: describe(rootErr) },
    tip: { annotationPx: annoTip, modelPx: modelTipPx, error: tipErr, direction: describe(tipErr), tipCornersPx: kp.tipCornersModel.map(([x, z]) => toPx(x, z)) },
    withinOneStud: tipErr ? { tip: Math.abs(tipErr.totalStuds) <= TOL.studsOneGrid, root: Math.abs(rootErr.totalStuds) <= TOL.studsOneGrid } : null,
    significant: tipErr ? {
      tip: Math.abs(tipErr.totalStuds) >= TOL.significantStuds,
      root: Math.abs(rootErr.totalStuds) >= TOL.significantStuds,
    } : null,
    pending: tipErr ? {
      tip: Math.abs(Math.abs(tipErr.totalStuds) - TOL.studsOneGrid) <= TOL.significantStuds,
      root: Math.abs(Math.abs(rootErr.totalStuds) - TOL.studsOneGrid) <= TOL.significantStuds,
    } : null,
  };
  rows.push({ side, point: 'rootMid', ...sidesOut[side].rootMid, direction: sidesOut[side].rootMid.direction });
  rows.push({ side, point: 'tip', ...sidesOut[side].tip, direction: sidesOut[side].tip.direction });
}

// ---------------------------------------------------------------- 6) 可见翼形覆盖（固定区域）
// 固定分析窗口 = 标注多边形外扩 1.5 格；照片侧「翼形区域」= 标注多边形本身。
function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}
const SUBPX = Math.max(2, Math.round(pxPerStud / 8));   // 采样步长（像素）
function rasterizePolygons(polys, bbox) {
  const set = new Set();
  for (const poly of polys) {
    for (let y = bbox.y0; y <= bbox.y1; y += SUBPX) {
      for (let x = bbox.x0; x <= bbox.x1; x += SUBPX) {
        if (pointInPoly(x, y, poly)) set.add(Math.round(x / SUBPX) + ',' + Math.round(y / SUBPX));
      }
    }
  }
  return set;
}
// 可见翼面在照片平面上的「四边形集合」（每个可见子格投影为一个四边形）
function visibleSurfacePolys(cells) {
  const out = [];
  const h = 1 / SUB;
  for (const c of cells) {
    const x0 = c.x - h / 2, x1 = c.x + h / 2, z0 = c.z - h / 2, z1 = c.z + h / 2;
    out.push([toPx(x0, z0), toPx(x1, z0), toPx(x1, z1), toPx(x0, z1)]);
  }
  return out;
}

const coverage = {};
const shiftSearch = {};
for (const side of ['-x', '+x']) {
  const annoPoly = anno.sides?.[side]?.polygon;
  const cells = visible[side];
  if (!annoPoly) { coverage[side] = { ok: false, reason: 'no-annotation-polygon' }; continue; }
  let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity;
  for (const [x, y] of annoPoly) { bx0 = Math.min(bx0, x); bx1 = Math.max(bx1, x); by0 = Math.min(by0, y); by1 = Math.max(by1, y); }
  // 分析窗口必须覆盖**标注区域 ∪ 模型翼面**：否则模型翼面偏出标注区域时会被窗口裁掉，
  // 「多覆盖面积」恒为 0、平移搜索也搜不回来（实测 modelArea 只剩 0.19 格²）。
  for (const cell of cells) {
    const h = 1 / SUB / 2;
    for (const [px, py] of [toPx(cell.x - h, cell.z - h), toPx(cell.x + h, cell.z + h)]) {
      bx0 = Math.min(bx0, px); bx1 = Math.max(bx1, px);
      by0 = Math.min(by0, py); by1 = Math.max(by1, py);
    }
  }
  const pad = 1.5 * pxPerStud;
  const bbox = { x0: Math.floor(bx0 - pad), x1: Math.ceil(bx1 + pad), y0: Math.floor(by0 - pad), y1: Math.ceil(by1 + pad) };
  if (!cells.length) { coverage[side] = { ok: false, reason: 'no-visible-wing' }; continue; }
  const A = rasterizePolygons([annoPoly], bbox);            // 照片标注区域
  const B = rasterizePolygons(visibleSurfacePolys(cells), bbox); // 模型可见翼面
  let inter = 0;
  for (const k of A) if (B.has(k)) inter++;
  const cellArea = (SUBPX / pxPerStud) ** 2;               // 每个采样格折算的格²
  const under = (A.size - inter) * cellArea;               // 漏覆盖（照片有、模型无）
  const over = (B.size - inter) * cellArea;                // 多覆盖（模型有、模型无对应）
  const union = A.size + B.size - inter;
  coverage[side] = {
    ok: true,
    iou: +(inter / Math.max(1, union)).toFixed(3),
    annotationAreaStuds2: +(A.size * cellArea).toFixed(2),
    modelAreaStuds2: +(B.size * cellArea).toFixed(2),
    intersectAreaStuds2: +(inter * cellArea).toFixed(2),
    underCoverageStuds2: +under.toFixed(2),
    overCoverageStuds2: +over.toFixed(2),
    sampleStepPx: SUBPX,
    bboxPx: bbox,
  };

  // 平移搜索：把「整体位置错」与「形状错」分开。
  // 在 ±4 格内搜使交并比最大的整数格平移，报告该平移与平移后的 IoU。
  let best = { dx: 0, dy: 0, iou: coverage[side].iou, inter: 0 };
  const R = 4;
  for (let dx = -R; dx <= R; dx++) {
    for (let dy = -R; dy <= R; dy++) {
      const shifted = new Set();
      const ox = dx * pxPerStud, oy = dy * pxPerStud;
      for (const k of B) {
        const [sx, sy] = k.split(',').map(Number);
        const px = sx * SUBPX + ox, py = sy * SUBPX + oy;
        if (px < bbox.x0 || px > bbox.x1 || py < bbox.y0 || py > bbox.y1) continue;
        shifted.add(Math.round(px / SUBPX) + ',' + Math.round(py / SUBPX));
      }
      let it = 0;
      for (const k of A) if (shifted.has(k)) it++;
      const u = A.size + shifted.size - it;
      const iou = it / Math.max(1, u);
      if (iou > best.iou + 1e-9) best = { dx, dy, iou: +iou.toFixed(3), inter: it };
    }
  }
  shiftSearch[side] = {
    bestShiftStuds: { towardTail: best.dx, towardOutboard: best.dy },
    iouAfterShift: best.iou,
    iouRaw: coverage[side].iou,
    note: 'bestShiftStuds 是把模型翼面平移到最佳重合所需位移（+towardTail 表示模型偏机尾）；平移后 IoU 反映「形状本身」的吻合度',
  };
}

// ---------------------------------------------------------------- 6.5) 整机尺度诊断
// 用同一把固定标尺量「模型宣称的整机长度」与「照片上实测的机头—机尾长度」。
// 这是把「主翼放错位置」与「整机长度解错」分开的关键数字：
// 若模型长度显著大于照片长度，翼在绝对坐标上必然整体偏后，而按比例看可能是对的。
const shipLength = (() => {
  const a = anno.axis?.noseTipPx, b = anno.axis?.tailPx;
  if (!a || !b) return null;
  const px = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return {
    photoLengthPx: +px.toFixed(1),
    photoLengthStuds: +(px / pxPerStud).toFixed(2),
    modelLengthStuds: +modelSpan.Z.toFixed(2),
    modelWidthStuds: +modelSpan.X.toFixed(2),
    lengthRatioModelOverPhoto: +(modelSpan.Z / (px / pxPerStud)).toFixed(3),
  };
})();

// ---------------------------------------------------------------- 7) 斜边方向
function bevelDirection(cells, side) {
  if (!cells || cells.length < 4) return { ok: false, reason: 'no-visible-wing' };
  // 沿横向分箱，取每箱的沿轴中点；斜率符号即「翼尖向机头/机尾偏移」
  const xs = cells.map((c) => c.x), zs = cells.map((c) => c.z);
  const xIn = side === '-x' ? Math.max(...xs) : Math.min(...xs);
  const xOut = side === '-x' ? Math.min(...xs) : Math.max(...xs);
  const bins = 5;
  const pts = [];
  for (let b = 0; b < bins; b++) {
    const lo = xIn + ((xOut - xIn) * b) / bins;
    const hi = xIn + ((xOut - xIn) * (b + 1)) / bins;
    const inBin = cells.filter((c) => (xIn <= xOut ? (c.x >= lo && c.x <= hi) : (c.x <= lo && c.x >= hi)));
    if (!inBin.length) continue;
    const mid = (Math.min(...inBin.map((c) => c.z)) + Math.max(...inBin.map((c) => c.z))) / 2;
    pts.push({ t: (b + 0.5) / bins, zMid: mid });
  }
  if (pts.length < 2) return { ok: false, reason: 'too-few-bins' };
  const dz = pts[pts.length - 1].zMid - pts[0].zMid;    // 向外移动时弦中点的移动（模型 z）
  return {
    ok: true,
    deltaZFromRootToTip: +dz.toFixed(2),
    // 模型 z 越大越靠机头：dz > 0 ⇒ 翼尖偏向机头；dz < 0 ⇒ 偏向机尾
    lean: Math.abs(dz) < 0.25 ? 'even' : (dz > 0 ? 'nose' : 'tail'),
    bins: pts.map((p) => ({ t: +p.t.toFixed(2), zMid: +p.zMid.toFixed(2) })),
  };
}
const bevel = {};
for (const side of ['-x', '+x']) {
  const m = bevelDirection(visible[side], side);
  const a = anno.sides?.[side]?.tipLean ?? null;
  bevel[side] = { ...m, annotation: a, match: (m.ok && a) ? (m.lean === a) : null };
}

// ---------------------------------------------------------------- 8) 输出
// 缺测统计：既包括「该侧根本没有可测点」（sides[side].ok === false），
// 也包括「有侧但某个点缺测」。缺测绝不能被当成 0 误差计入达标判断。
const sidesWithoutMeasurement = ['-x', '+x'].filter((s) => !sidesOut[s] || sidesOut[s].ok !== true);
const pointsWithoutMeasurement = rows.filter((r) => !r.error).length;

const tipErrs = rows.filter((r) => r.point === 'tip' && r.error);
const rootErrs = rows.filter((r) => r.point === 'rootMid' && r.error);
const result = {
  ok: true,
  version: 2,
  label,
  model: path.relative(ROOT, path.resolve(modelFile)).replace(/\\/g, '/'),
  annotation: path.relative(ROOT, path.resolve(annoFile)).replace(/\\/g, '/'),
  photoId: anno.photoId,
  pointRules: POINT_RULES,
  calibration: {
    ...calibration,
    frozen: true,
    note: '尺度/方向/原点只由照片凸点阵列、机身轴与机头决定；机翼评价点未参与拟合。整机长度或翼展变化不会重新缩放',
  },
  modelFrame: {
    span: { x0: modelSpan.x0, x1: modelSpan.x1, X: modelSpan.X },
    length: { z0: modelSpan.z0, z1: modelSpan.z1, Z: modelSpan.Z },
    centerX: modelCenterX,
    bodyHalfX,
    bodyWidthStuds: bodyHalfX * 2,
    note: 'bodyHalfX 由模型自身窄跨度众数推出（与模块名无关）',
  },
  visibleSurface: {
    subCellsPerStud: SUB,
    seenSubCells: cellMap.size,
    wingSubCells: { '-x': visible['-x'].length, '+x': visible['+x'].length },
    note: '俯视遮挡：每个子格取覆盖者中顶面最高者；内部锁片只有真正露在最上层时才计入',
  },
  sides: sidesOut,
  rows,
  coverage,
  shiftSearch,
  shipLength,
  bevel,
  summary: {
    tipTotalStuds: tipErrs.map((r) => r.error.totalStuds),
    rootTotalStuds: rootErrs.map((r) => r.error.totalStuds),
    tipWithinOneStud: tipErrs.length === 2 && sidesWithoutMeasurement.length === 0
      && tipErrs.every((r) => Math.abs(r.error.totalStuds) <= TOL.studsOneGrid),
    rootWithinOneStud: rootErrs.length === 2 && sidesWithoutMeasurement.length === 0
      && rootErrs.every((r) => Math.abs(r.error.totalStuds) <= TOL.studsOneGrid),
    maxTipStuds: tipErrs.length ? +Math.max(...tipErrs.map((r) => Math.abs(r.error.totalStuds))).toFixed(2) : null,
    maxRootStuds: rootErrs.length ? +Math.max(...rootErrs.map((r) => Math.abs(r.error.totalStuds))).toFixed(2) : null,
    missingMeasurements: sidesWithoutMeasurement.length * 2 + pointsWithoutMeasurement,
    sidesWithoutMeasurement,
    evidenceSufficient: sidesWithoutMeasurement.length === 0 && pointsWithoutMeasurement === 0,
    tolerance: TOL,
  },
};

if (has('out')) {
  fs.mkdirSync(path.dirname(path.resolve(argOf('out'))), { recursive: true });
  fs.writeFileSync(argOf('out'), JSON.stringify(result, null, 2));
}

// 叠图：标注边界、可见翼面边界、关键点与误差连线
if (has('overlay')) {
  const svg = [];
  const P = (p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`;
  for (const side of ['-x', '+x']) {
    const poly = anno.sides?.[side]?.polygon;
    if (poly) svg.push(`<polygon points="${poly.map(P).join(' ')}" fill="none" stroke="#2563eb" stroke-width="2"/>`);
    const cells = visible[side];
    for (const c of cells) {
      const h = 1 / SUB / 2;
      const q = [toPx(c.x - h, c.z - h), toPx(c.x + h, c.z - h), toPx(c.x + h, c.z + h), toPx(c.x - h, c.z + h)];
      svg.push(`<polygon points="${q.map(P).join(' ')}" fill="rgba(220,38,38,0.35)" stroke="none"/>`);
    }
    const s = sidesOut[side];
    if (s?.ok) {
      const a1 = s.rootMid.annotationPx, m1 = s.rootMid.modelPx;
      const a2 = s.tip.annotationPx, m2 = s.tip.modelPx;
      if (a1 && m1) svg.push(`<line x1="${a1[0]}" y1="${a1[1]}" x2="${m1[0]}" y2="${m1[1]}" stroke="#f59e0b" stroke-width="2.5"/>`);
      if (a2 && m2) svg.push(`<line x1="${a2[0]}" y1="${a2[1]}" x2="${m2[0]}" y2="${m2[1]}" stroke="#16a34a" stroke-width="2.5"/>`);
      for (const [k, pt, col] of [['A-root', a1, '#2563eb'], ['M-root', m1, '#f59e0b'], ['A-tip', a2, '#2563eb'], ['M-tip', m2, '#16a34a']]) {
        if (!pt) continue;
        svg.push(`<circle cx="${pt[0]}" cy="${pt[1]}" r="4" fill="none" stroke="${col}" stroke-width="2"/>`);
        svg.push(`<text x="${pt[0] + 6}" y="${pt[1] - 5}" font-size="13" font-family="monospace" fill="${col}" stroke="#fff" stroke-width="2.5" paint-order="stroke">${k}</text>`);
      }
      if (s.tip.error) svg.push(`<text x="${m2[0] + 8}" y="${m2[1] + 14}" font-size="13" font-family="monospace" fill="#111" stroke="#fff" stroke-width="2.5" paint-order="stroke">tip ${s.tip.error.totalStuds}格</text>`);
    }
  }
  const overlaySvg = `<svg width="${decoded.width}" height="${decoded.height}" xmlns="http://www.w3.org/2000/svg">${svg.join('')}</svg>`;
  fs.mkdirSync(path.dirname(path.resolve(argOf('overlay'))), { recursive: true });
  await sharp(photoFile)
    .composite([{ input: Buffer.from(overlaySvg), top: 0, left: 0 }])
    .png().toFile(path.resolve(argOf('overlay')));
  result.overlay = path.resolve(argOf('overlay'));
}

console.log(has('pretty') ? JSON.stringify(result, null, 2) : JSON.stringify(result));
