/**
 * @fileoverview 离线优先单零件识别辅助（T-I1 / W4.2）。
 * 提取裁剪图轮廓纵横比、填充率、镜像对称度、斜坡/拱洞特征与白平衡颜色，
 * 与本地 catalog/parts.json 几何特征索引匹配返回 Top-K 候选件号与目录缺失提示。
 * 第三方外部接口（如 Brickognize）默认严格关闭，仅在显式 allowRemote=true 时调用。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATE, mergeCatalogParts, partBoxes } from './core.js';
import { extractPhotoMask, maskBBox } from './diff.js';
import { samplePhotoColor } from './sample-color.js';

// sharp 是 optionalDependencies：顶层静态 import 会让纯 JSON 命令在未装 sharp
// 的机器上直接 ERR_MODULE_NOT_FOUND 崩掉。memoize 一次 import。
let sharpPromise = null;
async function loadSharp() {
  if (!sharpPromise) {
    sharpPromise = import('sharp').then((m) => m.default).catch((e) => {
      throw new Error(`零件识别需要可选依赖 sharp：npm i sharp（${e.message}）`);
    });
  }
  return sharpPromise;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let DEFAULT_CURATED = null;
let DEFAULT_EXTENDED = null;
let DEFAULT_MERGED = null;
const DESCRIPTOR_INDEX_CACHE = new WeakMap();

function getDefaultCuratedCatalog() {
  if (!DEFAULT_CURATED) {
    const p = path.join(__dirname, '../../catalog/parts.json');
    DEFAULT_CURATED = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : { parts: {} };
  }
  return DEFAULT_CURATED;
}

export function getDefaultExtendedCatalog() {
  if (!DEFAULT_EXTENDED) {
    const p = path.join(__dirname, '../../catalog/parts-ldraw.json');
    DEFAULT_EXTENDED = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : { parts: {} };
  }
  return DEFAULT_EXTENDED;
}

export function getDefaultMergedCatalog() {
  if (!DEFAULT_MERGED) {
    const curated = getDefaultCuratedCatalog();
    const ext = getDefaultExtendedCatalog();
    DEFAULT_MERGED = mergeCatalogParts(curated, ext);
  }
  return DEFAULT_MERGED;
}

function detectPartSignatures(def) {
  const kind = String(def.kind || def.category || 'brick').toLowerCase();
  const label = `${def.name || ''} ${def.zh || ''}`.toLowerCase();
  const sigs = new Set([kind]);
  if (kind === 'dish' || /\bdish\b|radar|碟/.test(label)) sigs.add('dish');
  if (kind === 'round' || kind === 'cone' || kind === 'cylinder' || /\b(round|cone|cylinder)\b|圆柱|圆锥/.test(label)) sigs.add('cylinder');
  if (kind === 'wedge' || /\bwedge\b|楔/.test(label)) sigs.add('wedge');
  if (kind === 'slope' || kind === 'cslope' || kind === 'islope') sigs.add('slope');
  if (kind === 'arch') sigs.add('arch');
  if (kind === 'bracket') sigs.add('bracket');
  return sigs;
}

function expectedKindProfile(def) {
  const kind = def.kind || def.category || 'brick';
  const sigs = detectPartSignatures(def);
  if (kind === 'slope' || kind === 'cslope') return { fill: 0.62, topTaper: 'narrow-top', hollowBottom: false, symH: 0.65, symV: 0.65 };
  if (kind === 'islope') return { fill: 0.64, topTaper: 'narrow-bottom', hollowBottom: false, symH: 0.65, symV: 0.65 };
  if (kind === 'arch') return { fill: 0.66, topTaper: 'arch-hollow', hollowBottom: true, symH: 0.92, symV: 0.68 };
  if (kind === 'bracket') return { fill: 0.52, topTaper: 'l-shape', hollowBottom: false, symH: 0.60, symV: 0.60 };
  if (sigs.has('wedge')) return { fill: 0.62, topTaper: 'taper', hollowBottom: false, symH: 0.65, symV: 0.65 };
  if (sigs.has('dish')) return { fill: 0.74, topTaper: 'curved', hollowBottom: false, symH: 0.95, symV: 0.75 };
  if (sigs.has('cylinder')) return { fill: 0.80, topTaper: 'flat', hollowBottom: false, symH: 0.95, symV: 0.95 };
  if (kind === 'tile') return { fill: 0.94, topTaper: 'flat', hollowBottom: false, symH: 0.96, symV: 0.96 };
  return { fill: 0.92, topTaper: 'flat', hollowBottom: false, symH: 0.96, symV: 0.96 };
}

/**
 * 对零件的真实 `partBoxes` 多盒实体在 `front`(X×Y)、`side`(Z×Y)、`top`(X×Z) 三个正交视角
 * 栅格化到 12×12 归一化网格，计算填充率、左右对称度、顶部/底部宽度比与底部中央镂空率。
 */
export function computeMultiBoxViewProfiles(partId, def, gridSize = 12) {
  let boxes = [];
  try {
    boxes = partBoxes({ id: '_prof', part: partId, at: [0, 0, 0], rot: 0, up: '+y' }, def) || [];
  } catch {
    boxes = [];
  }
  if (!boxes.length && Array.isArray(def?.size)) {
    const hx = Number(def.size[0] || 1) / 2;
    const hz = Number(def.size[1] || 1) / 2;
    const h = Number(def.h ?? 3);
    boxes = [{ x0: -hx, x1: hx, y0: 0, y1: h, z0: -hz, z1: hz }];
  }
  if (!boxes.length) return null;

  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  for (const b of boxes) {
    if (b.x0 < minX) minX = b.x0;
    if (b.x1 > maxX) maxX = b.x1;
    if (b.y0 < minY) minY = b.y0;
    if (b.y1 > maxY) maxY = b.y1;
    if (b.z0 < minZ) minZ = b.z0;
    if (b.z1 > maxZ) maxZ = b.z1;
  }

  const N = Math.max(6, gridSize | 0);
  const project = (axisU, axisV, flipV) => {
    const u0 = axisU === 'x' ? minX : minZ;
    const u1 = axisU === 'x' ? maxX : maxZ;
    const v0 = axisV === 'y' ? minY : minZ;
    const v1 = axisV === 'y' ? maxY : maxZ;
    const du = Math.max(1e-6, u1 - u0);
    const dv = Math.max(1e-6, v1 - v0);
    const grid = new Uint8Array(N * N);

    for (let r = 0; r < N; r++) {
      const vn = flipV ? 1 - (r + 0.5) / N : (r + 0.5) / N;
      const vVal = v0 + vn * dv;
      for (let c = 0; c < N; c++) {
        const un = (c + 0.5) / N;
        const uVal = u0 + un * du;
        for (let k = 0; k < boxes.length; k++) {
          const b = boxes[k];
          const bu0 = axisU === 'x' ? b.x0 : b.z0;
          const bu1 = axisU === 'x' ? b.x1 : b.z1;
          const bv0 = axisV === 'y' ? b.y0 : b.z0;
          const bv1 = axisV === 'y' ? b.y1 : b.z1;
          if (uVal >= bu0 && uVal <= bu1 && vVal >= bv0 && vVal <= bv1) {
            grid[r * N + c] = 1;
            break;
          }
        }
      }
    }

    let fg = 0;
    let symHit = 0;
    const rowWidths = new Array(N).fill(0);
    for (let r = 0; r < N; r++) {
      for (let c = 0; c < N; c++) {
        if (!grid[r * N + c]) continue;
        fg++;
        rowWidths[r]++;
        if (grid[r * N + (N - 1 - c)]) symHit++;
      }
    }

    const q = Math.max(1, Math.floor(N / 4));
    let topSum = 0, botSum = 0;
    for (let r = 0; r < q; r++) topSum += rowWidths[r] / N;
    for (let r = N - q; r < N; r++) botSum += rowWidths[r] / N;

    let botEmpty = 0, botTotal = 0;
    const cx0 = Math.floor(N * 0.3);
    const cx1 = Math.ceil(N * 0.7);
    const cy0 = Math.floor(N * 0.65);
    for (let r = cy0; r < N; r++) {
      for (let c = cx0; c < cx1; c++) {
        botTotal++;
        if (!grid[r * N + c]) botEmpty++;
      }
    }

    const vStudSpan = axisV === 'y' ? dv * PLATE : dv;
    return {
      boxCount: boxes.length,
      aspect: +(du / Math.max(0.2, vStudSpan)).toFixed(3),
      fill: +(fg / (N * N)).toFixed(3),
      symH: +(symHit / Math.max(1, fg)).toFixed(3),
      topWidthRatio: +(topSum / q).toFixed(3),
      botWidthRatio: +(botSum / q).toFixed(3),
      bottomHollowRatio: +(botEmpty / Math.max(1, botTotal)).toFixed(3),
    };
  };

  return {
    boxCount: boxes.length,
    front: project('x', 'y', true),
    side: project('z', 'y', true),
    top: project('x', 'z', false),
  };
}

/**
 * 构建并缓存目录多视角几何描述索引（含前/侧/顶正交长宽比、轮廓特征标签、multi-box 投影剖面与 `*Frame === 'mismatch'` 告警）。
 */
export function buildPartDescriptorIndex(catalog) {
  const partsObj = catalog?.parts;
  if (!partsObj || typeof partsObj !== 'object') return [];
  if (DESCRIPTOR_INDEX_CACHE.has(partsObj)) return DESCRIPTOR_INDEX_CACHE.get(partsObj);

  const index = [];
  for (const [partId, def] of Object.entries(partsObj)) {
    if (!def || !Array.isArray(def.size)) continue;
    const sx = Number(def.size[0] || 1);
    const sz = Number(def.size[1] || 1);
    const h = Number(def.h ?? 3);
    if (!Number.isFinite(sx) || !Number.isFinite(sz) || !Number.isFinite(h) || sx <= 0 || sz <= 0) continue;
    const ph = h * PLATE;
    const kind = def.kind || def.category || 'brick';
    const sigs = detectPartSignatures(def);
    const prof = expectedKindProfile(def);
    const boxProfile = computeMultiBoxViewProfiles(partId, def);
    const isExactShape = boxProfile && (boxProfile.boxCount > 1 || ['arch', 'slope', 'islope', 'cslope', 'bracket', 'corner', 'wedge'].includes(kind));

    const frontFill = isExactShape ? boxProfile.front.fill : prof.fill;
    const sideFill = isExactShape ? boxProfile.side.fill : prof.fill;
    const topFill = sigs.has('dish') || sigs.has('cylinder')
      ? 0.79
      : (sigs.has('wedge') ? (boxProfile?.top?.fill ?? 0.65) : (boxProfile?.top?.fill ?? 0.92));
    const topSym = sigs.has('wedge') ? 0.65 : (boxProfile?.top?.symH ?? 0.95);

    const views = [
      {
        view: 'front',
        group: 'front',
        aspect: sx / Math.max(0.2, ph),
        fill: frontFill,
        symH: isExactShape ? boxProfile.front.symH : prof.symH,
        boxFill: boxProfile?.front?.fill ?? frontFill,
        boxSymH: boxProfile?.front?.symH ?? prof.symH,
        topWidthRatio: boxProfile?.front?.topWidthRatio ?? 1,
        botWidthRatio: boxProfile?.front?.botWidthRatio ?? 1,
        bottomHollowRatio: boxProfile?.front?.bottomHollowRatio ?? 0,
      },
      {
        view: 'side',
        group: 'side',
        aspect: sz / Math.max(0.2, ph),
        fill: sideFill,
        symH: sigs.has('wedge') ? 0.9 : (isExactShape ? boxProfile.side.symH : prof.symH),
        boxFill: boxProfile?.side?.fill ?? sideFill,
        boxSymH: boxProfile?.side?.symH ?? prof.symH,
        topWidthRatio: boxProfile?.side?.topWidthRatio ?? 1,
        botWidthRatio: boxProfile?.side?.botWidthRatio ?? 1,
        bottomHollowRatio: boxProfile?.side?.bottomHollowRatio ?? 0,
      },
      {
        view: 'top-x',
        group: 'top',
        aspect: sx / Math.max(0.2, sz),
        fill: topFill,
        symH: topSym,
        boxFill: boxProfile?.top?.fill ?? topFill,
        boxSymH: boxProfile?.top?.symH ?? topSym,
        topWidthRatio: boxProfile?.top?.topWidthRatio ?? 1,
        botWidthRatio: boxProfile?.top?.botWidthRatio ?? 1,
        bottomHollowRatio: boxProfile?.top?.bottomHollowRatio ?? 0,
      },
      {
        view: 'top-z',
        group: 'top',
        aspect: sz / Math.max(0.2, sx),
        fill: topFill,
        symH: topSym,
        boxFill: boxProfile?.top?.fill ?? topFill,
        boxSymH: boxProfile?.top?.symH ?? topSym,
        topWidthRatio: boxProfile?.top?.topWidthRatio ?? 1,
        botWidthRatio: boxProfile?.top?.botWidthRatio ?? 1,
        bottomHollowRatio: boxProfile?.top?.bottomHollowRatio ?? 0,
      },
    ];

    const mismatchFrames = Object.keys(def).filter((k) => k.endsWith('Frame') && def[k] === 'mismatch');
    const connectorWarning = mismatchFrames.length > 0
      ? {
        code: 'connector-frame-mismatch',
        fields: mismatchFrames,
        msg: `零件 ${partId} 的扩展目录接口存在坐标系分歧（${mismatchFrames.join(', ')}=mismatch），连接位置需人工复核`,
      }
      : null;

    index.push({
      part: partId,
      def,
      zh: def.zh || def.name || partId,
      kind,
      size: def.size,
      h,
      isExtended: Boolean(def.auto),
      signatures: [...sigs],
      sigSet: sigs,
      boxProfile,
      views,
      connectorWarning,
    });
  }

  DESCRIPTOR_INDEX_CACHE.set(partsObj, index);
  return index;
}

/**
 * 从单零件掩膜提取纯几何形状特征（纵横比、填充率、上下收窄、底拱空洞、对称度、水平凸点估计）。
 */
export function extractPartMaskFeatures(mask, w, h) {
  const bbox = maskBBox(mask, w, h);
  if (!bbox) return null;
  const bw = bbox.maxX - bbox.minX + 1;
  const bh = bbox.maxY - bbox.minY + 1;
  const aspectRatio = +(bw / bh).toFixed(3);

  let fg = 0;
  let symHitH = 0;
  let symHitV = 0;
  const rowWidths = [];
  const rowLefts = [];
  const rowRights = [];
  let topHalfFg = 0, botHalfFg = 0;
  const midY = bbox.minY + Math.floor(bh / 2);

  for (let y = bbox.minY; y <= bbox.maxY; y++) {
    let rowFg = 0, l = bw, r = -1;
    for (let x = bbox.minX; x <= bbox.maxX; x++) {
      if (mask[y * w + x]) {
        fg++;
        rowFg++;
        const lx = x - bbox.minX;
        if (lx < l) l = lx;
        if (lx > r) r = lx;
        if (y < midY) topHalfFg++;
        else botHalfFg++;

        const mx = bbox.maxX - lx;
        if (mask[y * w + mx]) symHitH++;
        const my = bbox.maxY - (y - bbox.minY);
        if (mask[my * w + x]) symHitV++;
      }
    }
    rowWidths.push(rowFg);
    rowLefts.push(l <= r ? l : -1);
    rowRights.push(l <= r ? r : -1);
  }

  const fillRatio = +(fg / Math.max(1, bw * bh)).toFixed(3);
  const symH = +(symHitH / Math.max(1, fg)).toFixed(3);
  const symV = +(symHitV / Math.max(1, fg)).toFixed(3);

  const q = Math.max(1, Math.floor(rowWidths.length / 4));
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
  const topWidth = avg(rowWidths.slice(0, q)) / Math.max(1, bw);
  const midWidth = avg(rowWidths.slice(q, rowWidths.length - q)) / Math.max(1, bw);
  const botWidth = avg(rowWidths.slice(rowWidths.length - q)) / Math.max(1, bw);

  // 检测底部中央空洞（拱门特征）
  let botCenterEmpty = 0, botCenterTotal = 0;
  const cx0 = bbox.minX + Math.floor(bw * 0.3);
  const cx1 = bbox.minX + Math.ceil(bw * 0.7);
  const cy0 = bbox.minY + Math.floor(bh * 0.65);
  for (let y = cy0; y <= bbox.maxY; y++) {
    for (let x = cx0; x < cx1; x++) {
      botCenterTotal++;
      if (!mask[y * w + x]) botCenterEmpty++;
    }
  }
  const bottomHollowRatio = +(botCenterEmpty / Math.max(1, botCenterTotal)).toFixed(3);

  let shapeClass = 'box';
  if (bottomHollowRatio >= 0.55 && symH >= 0.78 && topWidth >= 0.7) {
    shapeClass = 'arch';
  } else if (topWidth < botWidth * 0.72 && fillRatio < 0.82) {
    shapeClass = 'slope';
  } else if (botWidth < topWidth * 0.72 && fillRatio < 0.82) {
    shapeClass = 'islope';
  } else if (fillRatio < 0.68) {
    shapeClass = 'bracket-or-open';
  }

  // 估计顶部凸点个数（查看顶行轮廓锯齿峰）
  const topBandEnd = Math.min(bbox.maxY, bbox.minY + Math.max(2, Math.floor(bh * 0.16)));
  let studPeaks = 0;
  let inPeak = false;
  for (let x = bbox.minX; x <= bbox.maxX; x++) {
    let colOn = false;
    for (let y = bbox.minY; y <= topBandEnd; y++) {
      if (mask[y * w + x] && (y === bbox.minY || !mask[(y - 1) * w + x])) {
        // 只有在顶面略低于上界时计为凸点突起
        if (y <= bbox.minY + Math.max(1, Math.floor(bh * 0.08))) {
          colOn = true;
          break;
        }
      }
    }
    if (colOn && !inPeak) { studPeaks++; inPeak = true; }
    else if (!colOn) { inPeak = false; }
  }

  return {
    bbox,
    widthPx: bw,
    heightPx: bh,
    aspectRatio,
    fillRatio,
    symH,
    symV,
    topWidthRatio: +topWidth.toFixed(3),
    midWidthRatio: +midWidth.toFixed(3),
    botWidthRatio: +botWidth.toFixed(3),
    bottomHollowRatio,
    shapeClass,
    estimatedTopPeaks: studPeaks,
  };
}

/**
 * 离线优先单零件识别：支持本地几何特征索引匹配 + 可选（默认关闭）的第三方适配器。
 */
export async function identifyPart({
  imagePath = null,
  imageBuffer = null,
  mask = null,
  rgba = null,
  w = null,
  h = null,
  catalog = null,
  wbRect = null,
  topK = 5,
  view = 'auto',
  includeExtended = false,
  allowRemote = false,
  remoteEndpoint = 'https://api.brickognize.com/predict/',
  fetchFn = null,
} = {}) {
  if (!['auto', 'front', 'side', 'top'].includes(view)) {
    throw new Error(`identifyPart：view 只能是 auto / front / side / top，收到 ${JSON.stringify(view)}`);
  }
  const cat = catalog?.parts
    ? catalog
    : (includeExtended ? getDefaultMergedCatalog() : getDefaultCuratedCatalog());
  const rawBuf = imageBuffer || (imagePath ? fs.readFileSync(imagePath) : null);

  let workMask = mask;
  let workRgba = rgba;
  let imgW = w;
  let imgH = h;
  let maskPath = 'direct';

  if (!workMask) {
    if (!rawBuf) throw new Error('identifyPart 需要 imagePath / imageBuffer / mask 之一');
    // 若 PNG 本身带有透明通道，优先使用 alpha 提取精确前景
    const sharp = await loadSharp();
    const decoded = await sharp(rawBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    imgW = decoded.info.width;
    imgH = decoded.info.height;
    workRgba = new Uint8Array(decoded.data);
    let alphaZero = 0;
    for (let i = 0; i < imgW * imgH; i++) {
      if (workRgba[i * 4 + 3] <= 8) alphaZero++;
    }
    if (alphaZero > imgW * imgH * 0.05) {
      workMask = new Uint8Array(imgW * imgH);
      for (let i = 0; i < imgW * imgH; i++) workMask[i] = workRgba[i * 4 + 3] > 8 ? 1 : 0;
      maskPath = 'alpha-channel';
    } else {
      const m = await extractPhotoMask(rawBuf, { height: Math.min(320, imgH) });
      workMask = m.mask;
      workRgba = m.rgba;
      imgW = m.w;
      imgH = m.h;
      maskPath = m.maskPath || 'flood-fill';
    }
  }

  const features = extractPartMaskFeatures(workMask, imgW, imgH);
  if (!features) {
    return {
      ok: false,
      error: '裁剪图中未检测到有效零件前景轮廓',
      maskPath,
      topMatches: [],
      remote: { enabled: false, skipped: true, reason: 'no-foreground' },
    };
  }

  let colorInfo = null;
  if (workRgba) {
    try {
      const b = features.bbox;
      colorInfo = await samplePhotoColor({
        rgba: workRgba,
        w: imgW,
        h: imgH,
        rect: [b.minX, b.minY, b.maxX - b.minX + 1, b.maxY - b.minY + 1],
        wbRect,
      });
    } catch {
      colorInfo = null;
    }
  }

  const aspectSim = (a, b) => (a > 0 && b > 0 ? Math.min(a, b) / Math.max(a, b) : 0);
  const index = buildPartDescriptorIndex(cat);
  const scored = [];

  for (const desc of index) {
    const candidateViews = view === 'auto'
      ? desc.views
      : desc.views.filter((v) => v.group === view);
    if (!candidateViews.length) continue;

    let bestView = candidateViews[0];
    let bestAspectScore = -1;
    for (const v of candidateViews) {
      const s = aspectSim(features.aspectRatio, v.aspect);
      if (s > bestAspectScore) { bestAspectScore = s; bestView = v; }
    }

    const expectedFill = bestView.fill;
    const fillScore = Math.max(0, 1 - Math.abs(features.fillRatio - expectedFill) * 1.4);
    const symScore = Math.max(0, 1 - Math.abs(features.symH - bestView.symH) * 1.15);

    let shapeBonus = 0;
    const kind = desc.kind;
    const sigs = desc.sigSet;
    if (features.shapeClass === 'slope' && (sigs.has('slope') || sigs.has('wedge'))) shapeBonus = 0.16;
    else if (features.shapeClass === 'islope' && kind === 'islope') shapeBonus = 0.16;
    else if (features.shapeClass === 'arch' && sigs.has('arch')) shapeBonus = 0.18;
    else if (features.shapeClass === 'bracket-or-open' && (sigs.has('bracket') || sigs.has('hinge'))) shapeBonus = 0.14;
    else if (features.shapeClass === 'box' && (['brick', 'plate', 'tile', 'round', 'snot'].includes(kind) || sigs.has('cylinder') || sigs.has('dish'))) shapeBonus = 0.10;
    else if (features.shapeClass !== 'box' && ['brick', 'plate', 'tile'].includes(kind)) shapeBonus = -0.10;

    // 多盒正交投影剖面加权（上下宽度分布 + 底部中央镂空率）
    const topWScore = Math.max(0, 1 - Math.abs(features.topWidthRatio - (bestView.topWidthRatio ?? 1)));
    const botWScore = Math.max(0, 1 - Math.abs(features.botWidthRatio - (bestView.botWidthRatio ?? 1)));
    const hollowScore = Math.max(0, 1 - Math.abs(features.bottomHollowRatio - (bestView.bottomHollowRatio ?? 0)));
    const multiBoxBonus = 0.08 * (0.35 * topWScore + 0.25 * botWScore + 0.40 * hollowScore);

    // 扁平件（plate/tile, h=1）与厚砖（h>=3）的长宽比偏好区分
    if (features.aspectRatio >= 2.2 && features.shapeClass === 'box' && desc.h === 1 && bestView.group !== 'top') {
      shapeBonus += 0.05;
    }
    // 扩展目录并存时，几何同分优先精选目录核心零件
    const curatedTie = (includeExtended && !desc.isExtended) ? 0.002 : 0;

    const total = Math.max(0, Math.min(1, 0.46 * bestAspectScore + 0.22 * fillScore + 0.14 * symScore + 0.10 + shapeBonus + multiBoxBonus + curatedTie));
    const reasons = [
      `aspect=${features.aspectRatio} vs ${bestView.view}(${bestView.aspect.toFixed(2)})`,
      `fill=${features.fillRatio} vs ${expectedFill}`,
      `profile=top:${bestView.topWidthRatio}/bot:${bestView.botWidthRatio}/hol:${bestView.bottomHollowRatio}`,
      `shape=${features.shapeClass}/${kind}`,
    ];
    const row = {
      part: desc.part,
      zh: desc.zh,
      kind,
      size: desc.size,
      h: desc.h,
      score: +total.toFixed(4),
      matchedView: bestView.view,
      reasons,
    };
    if (desc.connectorWarning) {
      row.connectorWarning = desc.connectorWarning;
    }
    scored.push(row);
  }

  scored.sort((a, b) => b.score - a.score || String(a.part).localeCompare(String(b.part)));
  const topMatches = scored.slice(0, Math.max(1, topK));
  const bestScore = topMatches[0]?.score ?? 0;

  const catalogGapHint = bestScore < 0.62
    ? {
      possibleMissingInCatalog: true,
      bestScore,
      hint: `本地精选目录最高匹配度仅 ${bestScore}（形状 ${features.shapeClass}, 纵横比 ${features.aspectRatio}, 填充率 ${features.fillRatio}），建议用 brickkit catalog --all 检索扩充目录或核对 LDraw 件号。`,
    }
    : {
      possibleMissingInCatalog: false,
      bestScore,
      hint: null,
    };

  let remote = { enabled: false, skipped: true, reason: 'offline-default' };
  if (allowRemote === true) {
    const doFetch = fetchFn || globalThis.fetch;
    if (typeof doFetch !== 'function') {
      remote = { enabled: true, called: false, error: '当前运行环境不支持 fetch' };
    } else if (!rawBuf) {
      remote = { enabled: true, called: false, error: '缺少原始图片字节流，无法上传第三方识别接口' };
    } else {
      try {
        const form = new FormData();
        form.append('query_image', new Blob([rawBuf], { type: 'image/png' }), 'crop.png');
        const resp = await doFetch(remoteEndpoint, { method: 'POST', body: form });
        if (!resp.ok) {
          remote = { enabled: true, called: true, status: resp.status, error: `远程服务返回 HTTP ${resp.status}` };
        } else {
          const data = await resp.json();
          remote = { enabled: true, called: true, endpoint: remoteEndpoint, items: data?.items || data?.predictions || data };
        }
      } catch (err) {
        remote = { enabled: true, called: true, endpoint: remoteEndpoint, error: String(err?.message || err) };
      }
    }
  }

  return {
    ok: true,
    mode: allowRemote ? 'offline+remote' : 'offline-only',
    maskPath,
    features,
    color: colorInfo ? {
      srgb: colorInfo.srgb,
      hex: colorInfo.hex,
      whiteBalance: colorInfo.whiteBalance,
      topColors: colorInfo.topMatches,
    } : null,
    topMatches,
    catalogGapHint,
    remote,
  };
}
