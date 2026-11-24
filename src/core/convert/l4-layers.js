import fs from 'node:fs';
import path from 'node:path';
import { validate, mergeCatalogParts } from '../core.js';
import {
  tileRegion,
  normalizeBomInventory,
  mapRgbToLdrawColor,
} from '../visual-hull.js';
import { estimateWhiteBalanceGains, matchLdrawColors, srgbToLab } from '../sample-color.js';
import { detectGridSeamGradients } from './l4-seams.js';

const L4_BRICK_A = [
  ['3001', 4, 2, 0],
  ['3002', 3, 2, 0],
  ['3003', 2, 2, 0],
  ['3010', 4, 1, 0],
  ['3622', 3, 1, 0],
  ['3004', 2, 1, 0],
  ['3001', 2, 4, 90],
  ['3002', 2, 3, 90],
  ['3010', 1, 4, 90],
  ['3622', 1, 3, 90],
  ['3004', 1, 2, 90],
  ['3005', 1, 1, 0],
];

const L4_BRICK_B = [
  ['3001', 2, 4, 90],
  ['3002', 2, 3, 90],
  ['3003', 2, 2, 0],
  ['3010', 1, 4, 90],
  ['3622', 1, 3, 90],
  ['3004', 1, 2, 90],
  ['3001', 4, 2, 0],
  ['3002', 3, 2, 0],
  ['3010', 4, 1, 0],
  ['3622', 3, 1, 0],
  ['3004', 2, 1, 0],
  ['3005', 1, 1, 0],
];

const L4_PLATE_A = [
  ['3020', 4, 2, 0],
  ['3021', 3, 2, 0],
  ['3022', 2, 2, 0],
  ['3023', 2, 1, 0],
  ['3020', 2, 4, 90],
  ['3021', 2, 3, 90],
  ['3023', 1, 2, 90],
  ['3024', 1, 1, 0],
];

const L4_PLATE_B = [
  ['3020', 2, 4, 90],
  ['3021', 2, 3, 90],
  ['3022', 2, 2, 0],
  ['3023', 1, 2, 90],
  ['3020', 4, 2, 0],
  ['3021', 3, 2, 0],
  ['3023', 2, 1, 0],
  ['3024', 1, 1, 0],
];

function collectSeams(placements, mask2D, W, D) {
  const xSeams = new Set();
  const zSeams = new Set();
  for (const p of placements) {
    const x1 = p.x + p.w;
    const z1 = p.z + p.d;
    if (p.x > 0 && mask2D[p.z]?.[p.x - 1]) xSeams.add(p.x);
    if (x1 < W && mask2D[p.z]?.[x1]) xSeams.add(x1);
    if (p.z > 0 && mask2D[p.z - 1]?.[p.x]) zSeams.add(p.z);
    if (z1 < D && mask2D[z1]?.[p.x]) zSeams.add(z1);
  }
  return { xSeams, zSeams };
}

function getDefaultCatalog() {
  try {
    const curated = JSON.parse(fs.readFileSync(path.resolve('catalog/parts.json'), 'utf8'));
    const ldrawPath = path.resolve('catalog/parts-ldraw.json');
    const ldraw = fs.existsSync(ldrawPath) ? JSON.parse(fs.readFileSync(ldrawPath, 'utf8')) : { parts: {} };
    const colors = JSON.parse(fs.readFileSync(path.resolve('catalog/colors.json'), 'utf8'));
    return {
      parts: mergeCatalogParts(ldraw.parts || {}, curated.parts || {}),
      colors: colors.colors || {},
    };
  } catch {
    return { parts: {}, colors: {} };
  }
}

async function decodeImageBuffer(photo, photoDir) {
  if (photo?.rgba && photo?.width && photo?.height) {
    return { rgba: photo.rgba, width: photo.width, height: photo.height };
  }
  const filePath = photo?.file ? (photoDir ? path.resolve(photoDir, photo.file) : path.resolve(photo.file)) : null;
  if (!filePath || !fs.existsSync(filePath)) return null;
  const sharp = (await import('sharp')).default;
  const { data, info } = await sharp(filePath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { rgba: data, width: info.width, height: info.height };
}

function inferCellGridFromRgba(decoded, photo, W, D, { wbRect = null, colorsMap = {}, defaultColor = 71 } = {}) {
  const { rgba, width, height } = decoded;
  const sub = Array.isArray(photo?.subject) && photo.subject.length === 4 ? photo.subject : [0.1, 0.1, 0.8, 0.8];
  const rx = Math.max(0, Math.round(sub[0] * width));
  const ry = Math.max(0, Math.round(sub[1] * height));
  const rw = Math.max(W, Math.round(sub[2] * width));
  const rh = Math.max(D, Math.round(sub[3] * height));

  // 背景参考色（外框四周像素均值）
  let bgR = 0, bgG = 0, bgB = 0, bgN = 0;
  const band = Math.max(4, Math.round(Math.min(width, height) * 0.04));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x < band || x >= width - band || y < band || y >= height - band) {
        const i = (y * width + x) * 4;
        bgR += rgba[i]; bgG += rgba[i + 1]; bgB += rgba[i + 2]; bgN++;
      }
    }
  }
  if (bgN > 0) { bgR /= bgN; bgG /= bgN; bgB /= bgN; } else { bgR = 245; bgG = 245; bgB = 245; }
  const [bgL, bgA, bgBVal] = srgbToLab(bgR, bgG, bgB);

  const wb = wbRect ? estimateWhiteBalanceGains(rgba, width, height, wbRect) : { gains: [1, 1, 1] };
  const [gr, gg, gb] = wb.gains || [1, 1, 1];

  const mask2D = Array.from({ length: D }, () => new Uint8Array(W));
  const color2D = Array.from({ length: D }, () => new Int16Array(W).fill(-1));

  for (let z = 0; z < D; z++) {
    for (let x = 0; x < W; x++) {
      const px0 = Math.min(width - 1, Math.max(0, Math.floor(rx + ((x + 0.2) / W) * rw)));
      const px1 = Math.min(width, Math.max(px0 + 1, Math.ceil(rx + ((x + 0.8) / W) * rw)));
      const py0 = Math.min(height - 1, Math.max(0, Math.floor(ry + ((z + 0.2) / D) * rh)));
      const py1 = Math.min(height, Math.max(py0 + 1, Math.ceil(ry + ((z + 0.8) / D) * rh)));
      let sr = 0, sg = 0, sb = 0, cnt = 0;
      for (let py = py0; py < py1; py++) {
        for (let px = px0; px < px1; px++) {
          const i = (py * width + px) * 4;
          sr += rgba[i]; sg += rgba[i + 1]; sb += rgba[i + 2]; cnt++;
        }
      }
      if (!cnt) continue;
      const r0 = sr / cnt, g0 = sg / cnt, b0 = sb / cnt;
      const [cL, ca, cbLab] = srgbToLab(r0, g0, b0);
      const distBg = Math.hypot(cL - bgL, ca - bgA, cbLab - bgBVal);
      if (distBg < 14) continue;
      mask2D[z][x] = 1;
      const cr = Math.min(255, Math.max(0, Math.round(r0 * gr)));
      const cg = Math.min(255, Math.max(0, Math.round(g0 * gg)));
      const cb = Math.min(255, Math.max(0, Math.round(b0 * gb)));
      const top = colorsMap && Object.keys(colorsMap).length
        ? matchLdrawColors([cr, cg, cb], { colors: colorsMap, topK: 1 })
        : [];
      color2D[z][x] = top[0] ? top[0].color : mapRgbToLdrawColor(cr, cg, cb);
    }
  }
  return { mask2D, color2D, wbApplied: Boolean(wbRect), defaultColor };
}

function resolveLayerGrid(photo, decoded, W, D, opts) {
  if (Array.isArray(photo?.grid) && photo.grid.length > 0) {
    const gD = photo.grid.length;
    const gW = Array.isArray(photo.grid[0]) ? photo.grid[0].length : W;
    const mask2D = Array.from({ length: gD }, () => new Uint8Array(gW));
    const color2D = Array.from({ length: gD }, () => new Int16Array(gW).fill(-1));
    for (let z = 0; z < gD; z++) {
      for (let x = 0; x < gW; x++) {
        const cell = photo.grid[z][x];
        if (cell === null || cell === undefined || cell === false || cell === 0 || cell === -1) continue;
        mask2D[z][x] = 1;
        if (typeof cell === 'number') color2D[z][x] = cell;
        else if (typeof cell === 'object' && Number.isInteger(cell.color)) color2D[z][x] = cell.color;
        else color2D[z][x] = opts.defaultColor ?? 71;
      }
    }
    return { mask2D, color2D, W: gW, D: gD, source: 'explicit-grid' };
  }
  if (!decoded) return null;
  const inferred = inferCellGridFromRgba(decoded, photo, W, D, opts);
  return { ...inferred, W, D, source: 'image-grid' };
}

function cellGradientFromColor2D(mask2D, color2D, W, D) {
  const xGrad = new Float64Array(W + 1);
  const zGrad = new Float64Array(D + 1);
  for (let z = 0; z < D; z++) {
    for (let x = 1; x < W; x++) {
      if (mask2D[z][x - 1] && mask2D[z][x] && color2D[z][x - 1] !== color2D[z][x]) xGrad[x] += 1 / Math.max(1, D);
    }
  }
  for (let z = 1; z < D; z++) {
    for (let x = 0; x < W; x++) {
      if (mask2D[z - 1][x] && mask2D[z][x] && color2D[z - 1][x] !== color2D[z][x]) zGrad[z] += 1 / Math.max(1, W);
    }
  }
  return { xGrad, zGrad };
}

/**
 * 合并两类**互相独立**的证据：
 *   · 颜色边界（相邻格颜色不同）—— 既有信号；
 *   · 同色砖缝（格线处的窄带亮度跃变）—— 阶段 D 新增。
 * 取较大值（两者都是 0..1 强度），并把来源分别留档，供状态判定与报告使用。
 */
function mergeGradients(colorGrad, seamGrad, W, D) {
  const xGrad = new Float64Array(W + 1);
  const zGrad = new Float64Array(D + 1);
  const source = { x: new Array(W + 1).fill(null), z: new Array(D + 1).fill(null) };
  for (let i = 0; i <= W; i++) {
    const c = colorGrad?.xGrad?.[i] ?? 0;
    const s = seamGrad?.xGrad?.[i] ?? 0;
    xGrad[i] = Math.max(c, s);
    source.x[i] = s > c ? 'seam' : (c > 0 ? 'color' : null);
  }
  for (let i = 0; i <= D; i++) {
    const c = colorGrad?.zGrad?.[i] ?? 0;
    const s = seamGrad?.zGrad?.[i] ?? 0;
    zGrad[i] = Math.max(c, s);
    source.z[i] = s > c ? 'seam' : (c > 0 ? 'color' : null);
  }
  return { xGrad, zGrad, source };
}

function majorityColor(color2D, mask2D, x0, z0, w, d, fallback) {
  const counts = new Map();
  for (let dz = 0; dz < d; dz++) {
    for (let dx = 0; dx < w; dx++) {
      const z = z0 + dz, x = x0 + dx;
      if (!mask2D[z]?.[x]) continue;
      const c = color2D[z][x];
      if (c >= 0) counts.set(c, (counts.get(c) || 0) + 1);
    }
  }
  let best = fallback, bestN = -1;
  for (const [c, n] of counts.entries()) {
    if (n > bestN) { bestN = n; best = c; }
  }
  return best;
}

/**
 * 为一个已铺件枚举「同样合法、占地相同」的替代件（供审核端判断歧义）。
 *
 * 只枚举能**完整铺满该矩形**的单个候选件（同占地），不生成跨件组合 —— 校验器会对每条
 * `alternatives[]` 做完整几何校验（零件存在/颜色整数/at·rot 合法/穿模/悬空），因此这里
 * 只能写与该位置同样合法的替换件，不能塞「另一套坐标」。
 */
function buildAlternatives(tile, candidates) {
  const out = [];
  const area = tile.w * tile.d;
  const seen = new Set([tile.part]);
  for (const [part, pw, pd, rot] of candidates) {
    if (pw * pd !== area || pw !== tile.w || pd !== tile.d) continue;
    if (seen.has(part)) continue;
    seen.add(part);
    out.push({ part, rot });
  }
  return out.slice(0, 3);
}

/**
 * L4 分层拆解高精度重建流水线（T-I3）：
 *   读取 kind === 'interior' 且带有层位元数据（yPlates / course / layer）的顶视拆解照片，
 *   自底向上反推每层内部与外围真实占据与颜色。
 *
 * 状态语义（阶段 D 修正）：
 *   · `confirmed` **仅**在独立用户确认（`opts.userConfirmed` / `photo.confirmed`）时使用；
 *   · 证据强（同色缝强度或颜色边界）→ `inferred`；存在同样合法的替代铺法/无证据 → `uncertain`；
 *   · 每个件的 `confidence` 由证据强度推导，不再是同一个常数。
 */
export async function reconstructFromL4Layers({
  photoSet,
  photoDir = null,
  dims = null,
  bom = null,
  wbRect = null,
  defaultColor = 71,
  name = 'L4 Layered Reconstruction',
  catalog = null,
  // 阶段 D：独立用户确认（唯一允许 confirmed 的来源）与同色缝检测参数
  userConfirmed = false,
  seamOpts = null,
} = {}) {
  const opts = { userConfirmed, seamOpts };
  const rawPhotos = Array.isArray(photoSet?.photos) ? photoSet.photos : [];
  const interior = rawPhotos.filter((p) => p && (p.kind === 'interior' || Number.isFinite(p.layer) || Number.isFinite(p.course) || Number.isFinite(p.yPlates)));
  if (!interior.length) {
    return { ok: false, reason: 'no-interior-layer-photos', layers: [], parts: [], model: null };
  }

  const cat = catalog || getDefaultCatalog();
  const sorted = interior.map((p, idx) => {
    const thickness = (p.thickness === 1 || p.unit === 'plate' || p.plate === true) ? 1 : 3;
    const yPlates = Number.isFinite(p.yPlates)
      ? Math.round(p.yPlates)
      : Number.isFinite(p.course)
        ? Math.round((p.course - 1) * thickness)
        : Number.isFinite(p.layer)
          ? Math.round(p.layer * thickness)
          : idx * thickness;
    return { photo: p, yPlates, thickness, origIdx: idx };
  }).sort((a, b) => a.yPlates - b.yPlates || a.origIdx - b.origIdx);

  const bomBudget = normalizeBomInventory(bom);
  const firstGrid = sorted[0]?.photo?.grid;
  const W = Number(dims?.xStuds || dims?.width || (Array.isArray(firstGrid?.[0]) ? firstGrid[0].length : 6));
  const D = Number(dims?.zStuds || dims?.depth || (Array.isArray(firstGrid) ? firstGrid.length : 6));

  const parts = [];
  const steps = [];
  const layers = [];
  let partSeq = 0;
  let prevSeams = null;

  for (let i = 0; i < sorted.length; i++) {
    const { photo, yPlates, thickness } = sorted[i];
    const stepN = i + 1;
    const decoded = photo.grid ? null : await decodeImageBuffer(photo, photoDir);
    const grid = resolveLayerGrid(photo, decoded, W, D, {
      wbRect: photo.wbRect || wbRect,
      colorsMap: cat.colors || {},
      defaultColor,
    });
    if (!grid) {
      layers.push({ id: photo.id || `layer_${i}`, yPlates, thickness, skipped: true, reason: 'missing-image-or-grid' });
      continue;
    }

    const pattern = i % 2 === 0 ? 'A' : 'B';
    const candidates = thickness === 1
      ? (pattern === 'A' ? L4_PLATE_A : L4_PLATE_B)
      : (pattern === 'A' ? L4_BRICK_A : L4_BRICK_B);
    const colorGradient = cellGradientFromColor2D(grid.mask2D, grid.color2D, grid.W, grid.D);
    // 同色缝：回到原始像素在格线两侧取窄带（照片解码可用时）；显式格网没有像素，只能靠颜色边界
    const seam = decoded
      ? detectGridSeamGradients(decoded, photo, grid.W, grid.D, opts.seamOpts || {})
      : { xGrad: new Float64Array(grid.W + 1), zGrad: new Float64Array(grid.D + 1), segments: { x: [], z: [] }, diagnostics: { reason: 'explicit-grid-no-pixels' } };
    const edgeGradient = mergeGradients(colorGradient, seam, grid.W, grid.D);
    const seamCtx = {
      ...(prevSeams ? { avoidXSeams: prevSeams.xSeams, avoidZSeams: prevSeams.zSeams } : {}),
      ...(bomBudget ? { bomBudget } : {}),
      edgeGradient: { xGrad: edgeGradient.xGrad, zGrad: edgeGradient.zGrad },
    };

    const tiles = tileRegion(grid.mask2D, grid.W, grid.D, candidates, pattern, seamCtx);
    prevSeams = collectSeams(tiles, grid.mask2D, grid.W, grid.D);

    // ---- 证据强度：跨缝证据（颜色边界/同色缝）+ 是否存在同样合法的替代铺法 ----
    const seamPlanes = {
      x: (seam.segments?.x || []).filter((s) => s.strength > 0).map((s) => ({ k: s.k, strength: s.strength, run: s.run })),
      z: (seam.segments?.z || []).filter((s) => s.strength > 0).map((s) => ({ k: s.k, strength: s.strength, run: s.run })),
    };
    const colorPlanes = {
      x: Array.from(edgeGradient.source.x.entries()).filter(([, v]) => v === 'color').map(([i]) => i),
      z: Array.from(edgeGradient.source.z.entries()).filter(([, v]) => v === 'color').map(([i]) => i),
    };
    const tileBoundaries = new Set();
    for (const t of tiles) {
      if (t.x > 0) tileBoundaries.add('x' + t.x);
      if (t.x + t.w < grid.W) tileBoundaries.add('x' + (t.x + t.w));
      if (t.z > 0) tileBoundaries.add('z' + t.z);
      if (t.z + t.d < grid.D) tileBoundaries.add('z' + (t.z + t.d));
    }
    const seamUsed = [...seamPlanes.x.map((s) => 'x' + s.k), ...seamPlanes.z.map((s) => 'z' + s.k)].filter((k) => tileBoundaries.has(k));
    const seamUnused = [...seamPlanes.x.map((s) => 'x' + s.k), ...seamPlanes.z.map((s) => 'z' + s.k)].filter((k) => !tileBoundaries.has(k));

    const evidenceId = photo.id || photo.file || `interior_${i + 1}`;
    const stepPartIds = [];
    for (const t of tiles) {
      const id = `p${++partSeq}`;
      stepPartIds.push(id);
      // 该件是否被「缝证据」切开：任一侧边界落在同色缝平面上
      const seamEdges = [];
      if (t.x > 0 && seamPlanes.x.some((s) => s.k === t.x)) seamEdges.push({ axis: 'x', at: t.x, strength: seamPlanes.x.find((s) => s.k === t.x).strength });
      if (t.x + t.w < grid.W && seamPlanes.x.some((s) => s.k === t.x + t.w)) seamEdges.push({ axis: 'x', at: t.x + t.w, strength: seamPlanes.x.find((s) => s.k === t.x + t.w).strength });
      if (t.z > 0 && seamPlanes.z.some((s) => s.k === t.z)) seamEdges.push({ axis: 'z', at: t.z, strength: seamPlanes.z.find((s) => s.k === t.z).strength });
      if (t.z + t.d < grid.D && seamPlanes.z.some((s) => s.k === t.z + t.d)) seamEdges.push({ axis: 'z', at: t.z + t.d, strength: seamPlanes.z.find((s) => s.k === t.z + t.d).strength });
      const colorEdges = [];
      if (t.x > 0 && colorPlanes.x.includes(t.x)) colorEdges.push({ axis: 'x', at: t.x });
      if (t.x + t.w < grid.W && colorPlanes.x.includes(t.x + t.w)) colorEdges.push({ axis: 'x', at: t.x + t.w });
      if (t.z > 0 && colorPlanes.z.includes(t.z)) colorEdges.push({ axis: 'z', at: t.z });
      if (t.z + t.d < grid.D && colorPlanes.z.includes(t.z + t.d)) colorEdges.push({ axis: 'z', at: t.z + t.d });

      // 替代解释：同占地是否可用「更小的件」铺（存在被缝证据支持但当前未采用的切分）
      const alternatives = buildAlternatives(t, candidates);

      // ---- 状态：confirmed 只给「独立用户确认」；其余按证据强弱分 inferred / uncertain ----
      const userConfirmed = opts.userConfirmed === true || photo.confirmed === true;
      const strongestSeam = seamEdges.reduce((m, e) => Math.max(m, e.strength || 0), 0);
      const hasStrongEvidence = strongestSeam >= 0.35 || colorEdges.length > 0;
      let status;
      if (userConfirmed) status = 'confirmed';
      else if (alternatives.length >= 2) status = 'uncertain';
      else if (hasStrongEvidence) status = 'inferred';
      else status = 'uncertain';
      const confidence = userConfirmed
        ? 0.99
        : +Math.min(0.9, Math.max(0.35,
          0.45
          + 0.35 * Math.min(1, strongestSeam / 0.6)
          + 0.10 * Math.min(1, colorEdges.length / 2)
          - 0.20 * Math.min(1, alternatives.length / 2),
        )).toFixed(2);

      parts.push({
        id,
        part: t.part,
        color: majorityColor(grid.color2D, grid.mask2D, t.x, t.z, t.w, t.d, defaultColor),
        at: [t.x, yPlates, t.z],
        rot: t.rot,
        step: stepN,
        status,
        confidence,
        evidence: [evidenceId],
        ...(seamEdges.length ? { seamEvidence: seamEdges } : {}),
        ...(colorEdges.length ? { colorEvidence: colorEdges } : {}),
        ...(alternatives.length ? { alternatives } : {}),
      });
    }

    steps.push({ n: stepN, title: photo.note || `L4 第 ${stepN} 层 (y=${yPlates})`, parts: stepPartIds });
    layers.push({
      id: evidenceId,
      yPlates,
      thickness,
      source: grid.source,
      occupiedCells: grid.mask2D.reduce((s, row) => s + row.reduce((a, b) => a + b, 0), 0),
      partCount: tiles.length,
      seams: {
        planes: seamPlanes,
        colorPlanes,
        used: seamUsed,
        unused: seamUnused,
        diagnostics: seam.diagnostics ?? null,
      },
    });
  }

  const anyUserConfirmed = opts.userConfirmed === true || rawPhotos.some((p) => p && p.confirmed === true);
  const model = {
    format: 'brickbuild',
    version: '0.3',
    meta: {
      name,
      front: '+z',
      pipeline: 'l4-layered-reconstruction',
      // 只有真的存在用户确认时才写 confirmedBy（旧实现无条件写 'interior-disassembly-layers'，
      // 等于把「算法推断」冒充「独立确认」）
      ...(anyUserConfirmed ? { confirmedBy: opts.userConfirmed === true ? 'user' : 'user-photo-confirmed' } : {}),
      statusSemantics: 'confirmed = 独立用户确认；inferred = 有可区分的边缘证据；uncertain = 存在同样合法的替代铺法或证据不足',
    },
    parts,
    steps,
  };

  const validation = validate(model, cat, { seamAudit: true });
  const confirmedCount = parts.filter((p) => p.status === 'confirmed').length;
  const inferredCount = parts.filter((p) => p.status === 'inferred').length;
  const uncertainCount = parts.filter((p) => p.status === 'uncertain').length;
  const withAlternatives = parts.filter((p) => Array.isArray(p.alternatives) && p.alternatives.length).length;
  const seamSplitParts = parts.filter((p) => Array.isArray(p.seamEvidence) && p.seamEvidence.length).length;
  const statusBasis = confirmedCount > 0
    ? '本轮存在独立用户确认（opts.userConfirmed 或 photo.confirmed），这些件标 confirmed'
    : (inferredCount > 0
      ? `无独立用户确认：${inferredCount} 件按可区分边缘证据标 inferred，${uncertainCount} 件因存在同样合法的替代铺法或证据不足标 uncertain`
      : '无独立用户确认且无可用边缘证据：全部标 uncertain（需要补拍清晰格线或在审核端确认）');

  return {
    ok: parts.length > 0 && validation.ok,
    model,
    parts,
    layers,
    stats: {
      layerCount: layers.length,
      partCount: parts.length,
      confirmedCount,
      inferredCount,
      uncertainCount,
      withAlternatives,
      seamSplitParts,
      statusBasis,
      valid: validation.ok,
      errors: validation.errors.length,
      warnings: validation.warnings.length,
    },
    validation,
  };
}
