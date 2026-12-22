/**
 * @fileoverview Deterministic multi-view global camera registration and
 * occlusion-respecting instance-owner reprojection (`registerViews`).
 *
 * Pure CPU algorithm: zero I/O, zero timestamps, zero randomness, bounded work.
 *
 * ── Algorithm overview ──────────────────────────────────────────────────────
 * 1. Validate model geometry completeness (missing catalog part, partBoxes
 *    failure, or unresolved hinge/subassembly pose rejects the run so rays
 *    never project through missing objects).
 * 2. Validate each frame (dimensions, whole-model kind, non-degraded, binary
 *    mask sanity: empty/tiny/overfull/fragmented/noisy masks abstain).
 * 3. Across SHA-256-deduplicated exterior frames, run a bounded coarse-to-fine
 *    search for a small shared yaw bias Δaz (±25°), preserving relative
 *    azimuth differences. Adopt Δaz only with meaningful gain over Δaz=0, no
 *    competing local peak separated by a valley, and multi-view consensus
 *    (bounded regression and per-frame regret); otherwise keep declared yaw.
 * 4. Call `projectVisibleOwners(model, catalog, { az, el, w, h, pad: 0.08 })`
 *    at the final pose and refine one global 2D similarity transform
 *    `(scale, dx, dy, roll)` within plausible bounds:
 *      - `rollLocked: true` -> preserve declared roll verbatim.
 *      - `exterior` (unlocked) -> bounded handheld tilt refinement (±20°).
 *      - `top` / `bottom` (unlocked) -> independent 360° in-plane alignment
 *        with symmetry/multi-mode ambiguity abstention.
 * 5. Warp `owners` into the resized photo grid via exact inverse nearest-
 *    neighbor lookup (no owner ID interpolation; -1 background, -2 depth tie,
 *    >=0 index into `ids`) over the FULL w×h frame (retaining owners projected
 *    outside photo foreground).
 *
 * ── Expected quality thresholds (REGISTRATION_THRESHOLDS) ───────────────────
 * - Full-frame silhouette IoU >= 0.60 (counting off-canvas model clipping).
 * - Model precision >= 0.62, photo recall >= 0.62, clipped area <= 15%.
 * - BBox aspect similarity >= 0.55 (tolerates thin wingtip/antenna perspective
 *   foreshortening while rejecting gross aspect mismatches).
 * - Uniform scale in [0.12, 2.5] and within ±22% of natural bbox/area scale.
 * - Common yaw adoption: mean IoU gain >= 0.015 over Δaz=0, margin >= 0.012
 *   over any competing local peak >= 8° away, single-view drop <= 0.05, and
 *   per-frame regret <= 0.12 for far (>=12°) individual yaw peaks.
 * - Top/bottom non-declared roll adoption: margin >= 0.02 over any competing
 *   peak >= 20° away; unlocked top/bottom fits at or near declared roll also
 *   compare instance-owner correspondence against competing peaks and abstain
 *   as `uncertain` whenever competing fits swap instance ownership (while
 *   keeping genuinely invariant single-object ownership registered).
 *
 * ── Projection limitations (REGISTRATION_LIMITATIONS) ───────────────────────
 * - Orthographic approximation (pad=0.08): omits perspective/lens distortion.
 * - Silhouette-only: never uses expected colors or part links to move parts or
 *   inflate scores; purely color-asymmetric shapes remain silhouette-symmetric.
 * - Single rigid global transform per view; no per-part transform freedom.
 * - Output `owners` is a geometric projection hypothesis, never a part identity
 *   claim; uncertain views emit `transform: null`, `ids: []`, and all -1 owners.
 */

import { PLATE, partBoxes } from '../core.js';
import { initialJointValue } from '../mechanism-pose.js';
import { isAngledRestSpec, obbToAabb, transformBoxesToObbs } from '../geom/angled-subassembly.js';
import { projectVisibleOwners } from '../repair/visibility.js';
import { aspectSim } from '../diff/metrics.js';
import { compareRetakeYaw } from '../repair/retake-registration-guard.js';

export const REGISTER_PAD = 0.08;

export const REGISTRATION_THRESHOLDS = Object.freeze({
  minIoU: 0.60,
  minPrecision: 0.62,
  minRecall: 0.62,
  minAspectSim: 0.55,
  maxClippedRatio: 0.15,
  minScale: 0.12,
  maxScale: 2.5,
  maxScaleDriftRatio: 0.22,
  maxCommonYawDeg: 25,
  commonYawCoarseStep: 5,
  commonYawMinGain: 0.015,
  commonYawAmbiguityMargin: 0.012,
  commonYawMaxSingleRegression: 0.05,
  commonYawMaxFrameRegret: 0.12,
  commonYawConflictMinSepDeg: 12,
  commonYawMinBestMean: 0.45,
  yawPeakMinSepDeg: 8,
  maxExteriorRollDeg: 20,
  rollMinGain: 0.015,
  inPlaneAmbiguityMargin: 0.02,
  inPlanePeakMinSepDeg: 20,
  minResolution: 16,
  maxResolution: 256,
  maxPixels: 256 * 256,
  minMaskPixels: 16,
  minMaskRatio: 0.004,
  maxMaskRatio: 0.92,
  minLargestCcRatio: 0.55,
  maxIsoperimetricRatio: 28,
  maxIsolatedPixelRatio: 0.15,
});

export const REGISTRATION_LIMITATIONS = Object.freeze([
  '正交投影近似：采用正交相机（pad=0.08），不建模近距透视或镜头畸变，近拍边缘件可能存在残余像素偏移。',
  '纯轮廓几何配准：仅使用前景掩膜与 3D 实体盒轮廓，不使用颜色或连接关系移动零件或抬高分数。',
  '每视角单一全局变换：外景共享有界小偏航偏置，顶/底独立平面内旋转，严禁逐零件自由变换。',
  '保守弃权机制：缺件/几何不完整、对称歧义、掩膜空/噪/碎或贴合未达门槛时一律输出 uncertain 且 transform=null。',
  '投影归属非身份认定：owners 仅为模型几何在配准姿态下的可见归属假设，并列深度保留 -2，不插值 owner ID。',
]);

const VALID_KINDS = new Set(['exterior', 'top', 'bottom']);
const COARSE_MAX_SIDE = 64;
const VERIFY_MAX_SIDE = 112;
const NO_AMBIGUITY = Object.freeze({ checked: false, ambiguous: false, symmetricToDeclared: false, competingModes: [] });

const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const cleanZero = (v) => (Object.is(v, -0) ? 0 : v);
const roundN = (v, d) => { const f = 10 ** d; return cleanZero(Math.round(v * f) / f); };
const normAz = (deg) => cleanZero((((deg % 360) + 360) % 360));
const angleDiffDeg = (a, b) => {
  let d = (((a - b) % 360) + 540) % 360 - 180;
  return cleanZero(d <= -180 ? d + 360 : d);
};

function resolveCatalogParts(catalog) {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) return null;
  if (catalog.parts && typeof catalog.parts === 'object' && !Array.isArray(catalog.parts)) return catalog.parts;
  const keys = Object.keys(catalog);
  return keys.length && keys.every((k) => catalog[k] && typeof catalog[k] === 'object') ? catalog : null;
}

/* ───────────────────── 1. Geometry completeness check ───────────────────── */

function collectPoseSpecs(model) {
  const specs = [];
  const unresolved = new Set();
  for (const m of Array.isArray(model?.mechanisms) ? model.mechanisms : []) {
    if (!m || typeof m !== 'object' || (m.type !== undefined && m.type !== 'hinge')) continue;
    const ids = Array.isArray(m.parts) ? m.parts.filter((id) => typeof id === 'string' && id) : [];
    if (!ids.length) continue;
    let angle;
    try { angle = initialJointValue(m); } catch { for (const id of ids) unresolved.add(id); continue; }
    if (!isFiniteNum(angle)) { for (const id of ids) unresolved.add(id); continue; }
    if (Math.abs(angle) <= 1e-4) continue;
    const spec = { id: m.id ?? null, type: 'hinge', parts: ids, pivot: m.pivot, axis: m.axis, restAngle: angle };
    if (!isAngledRestSpec(spec)) { for (const id of ids) unresolved.add(id); continue; }
    specs.push(spec);
  }
  for (const s of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
    if (!s || typeof s !== 'object') continue;
    const ids = Array.isArray(s.parts) ? s.parts.filter((id) => typeof id === 'string' && id) : [];
    if (!ids.length) continue;
    if (isAngledRestSpec(s)) specs.push({ ...s, type: 'subassembly' });
    else if (isFiniteNum(s.restAngle) && Math.abs(s.restAngle) > 1e-4) for (const id of ids) unresolved.add(id);
  }
  return { specs, unresolved };
}

function collectModelGeometry(model, catalogParts) {
  const { specs, unresolved } = collectPoseSpecs(model);
  const poseByPart = new Map();
  for (const spec of specs) for (const id of spec.parts) if (!poseByPart.has(id)) poseByPart.set(id, spec);

  const allBoxes = [];
  const issues = [];
  const seen = new Set();
  let rasterizableParts = 0;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;

  for (let i = 0; i < model.parts.length; i++) {
    const p = model.parts[i];
    if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id) {
      issues.push({ code: 'invalid-part-id', msg: `model.parts[${i}] 缺少有效字符串 id` });
      continue;
    }
    if (seen.has(p.id)) {
      issues.push({ code: 'duplicate-part-id', partId: p.id, msg: `模型零件 id 重复: ${p.id}` });
      continue;
    }
    seen.add(p.id);

    const partKey = String(p.part ?? '');
    const def = catalogParts[partKey];
    if (!def) {
      issues.push({ code: 'incomplete-model-geometry', partId: p.id, msg: `零件 ${p.id} 的件号 ${partKey} 不在目录中，拒绝穿透缺件投影` });
      continue;
    }
    if (unresolved.has(p.id)) {
      issues.push({ code: 'incomplete-model-geometry', partId: p.id, msg: `零件 ${p.id} 声明的机关/斜装姿态无法解算，拒绝投影` });
      continue;
    }
    if (def.occupies === false) continue;

    let world;
    try { world = partBoxes(p, def); } catch (err) {
      issues.push({ code: 'incomplete-model-geometry', partId: p.id, msg: `零件 ${p.id} 无法生成实体盒: ${err?.message ?? 'schema error'}` });
      continue;
    }
    if (!Array.isArray(world) || !world.length) {
      issues.push({ code: 'incomplete-model-geometry', partId: p.id, msg: `零件 ${p.id} 生成了空实体盒` });
      continue;
    }

    let metric = [];
    for (const b of world) {
      if (!b) continue;
      const { x0, x1, y0, y1, z0, z1 } = b;
      if ([x0, x1, y0, y1, z0, z1].every(isFiniteNum)) metric.push([x0, x1, y0 * PLATE, y1 * PLATE, z0, z1]);
    }
    if (!metric.length) {
      issues.push({ code: 'incomplete-model-geometry', partId: p.id, msg: `零件 ${p.id} 实体盒包含非有限坐标` });
      continue;
    }

    const spec = poseByPart.get(p.id);
    if (spec) {
      const asBags = metric.map((b) => ({ x0: b[0], x1: b[1], y0: b[2] / PLATE, y1: b[3] / PLATE, z0: b[4], z1: b[5] }));
      metric = transformBoxesToObbs(asBags, spec).map((obb) => {
        const a = obbToAabb(obb);
        return [a.x0, a.x1, a.y0 * PLATE, a.y1 * PLATE, a.z0, a.z1];
      });
    }

    rasterizableParts += 1;
    for (const b of metric) {
      allBoxes.push(b);
      if (b[0] < minX) minX = b[0];
      if (b[1] > maxX) maxX = b[1];
      if (b[2] < minY) minY = b[2];
      if (b[3] > maxY) maxY = b[3];
      if (b[4] < minZ) minZ = b[4];
      if (b[5] > maxZ) maxZ = b[5];
    }
  }
  return { boxes: allBoxes, bounds: minX <= maxX ? [minX, maxX, minY, maxY, minZ, maxZ] : null, rasterizableParts, issues };
}

/* ────────────── 2. Fast silhouette rasterizer (same camera as visibility.js) ────────────── */

function summarizeMask(mask, w, h) {
  let minX = w, minY = h, maxX = -1, maxY = -1, sx = 0, sy = 0, fgCount = 0;
  const rowSpans = [];
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let rMin = w, rMax = -1;
    for (let x = 0; x < w; x++) {
      if (!mask[row + x]) continue;
      fgCount += 1; sx += x + 0.5; sy += y + 0.5;
      if (x < rMin) rMin = x;
      if (x > rMax) rMax = x;
    }
    if (rMax >= rMin) {
      rowSpans.push(y, rMin, rMax);
      if (rMin < minX) minX = rMin;
      if (rMax > maxX) maxX = rMax;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return {
    w, h, mask, fgCount,
    rowSpans: Int16Array.from(rowSpans),
    bbox: fgCount ? { minX, minY, maxX, maxY } : null,
    centroid: fgCount ? { x: sx / fgCount, y: sy / fgCount } : null,
  };
}

function rasterizeSilhouette(geom, az, el, w, h, pad = REGISTER_PAD) {
  const mask = new Uint8Array(w * h);
  if (!geom.bounds || !geom.boxes.length) return summarizeMask(mask, w, h);
  const [minX, maxX, minY, maxY, minZ, maxZ] = geom.bounds;
  const cx = (minX + maxX) * 0.5, cy = (minY + maxY) * 0.5, cz = (minZ + maxZ) * 0.5;
  const clampedEl = Math.abs(el) >= 89.9 ? Math.sign(el || 1) * 89.9 : el;
  const a = (az * Math.PI) / 180, e = (clampedEl * Math.PI) / 180;
  const w0 = Math.sin(a) * Math.cos(e), w1 = Math.sin(e), w2 = Math.cos(a) * Math.cos(e);
  const u0 = Math.cos(a), u2 = -Math.sin(a);
  const v0 = -Math.sin(a) * Math.sin(e), v1 = Math.cos(e), v2 = -Math.cos(a) * Math.sin(e);

  let hw = 0, hh = 0;
  for (let i = 0; i < 8; i++) {
    const dx = ((i & 1) ? maxX : minX) - cx, dy = ((i & 2) ? maxY : minY) - cy, dz = ((i & 4) ? maxZ : minZ) - cz;
    hw = Math.max(hw, Math.abs(dx * u0 + dz * u2));
    hh = Math.max(hh, Math.abs(dx * v0 + dy * v1 + dz * v2));
  }
  if (hw <= 1e-6) hw = 1;
  if (hh <= 1e-6) hh = 1;
  const ar = w / Math.max(1, h);
  if (ar > hw / hh) hw = hh * ar; else hh = hw / ar;
  hw *= (1 + pad); hh *= (1 + pad);

  const sxScale = (0.5 * w) / hw, syScale = (0.5 * h) / hh, halfW = 0.5 * w, halfH = 0.5 * h;
  const fillTri = (x0, y0, x1, y1, x2, y2) => {
    const minPx = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const maxPx = Math.min(w - 1, Math.floor(Math.max(x0, x1, x2)));
    const minPy = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxPy = Math.min(h - 1, Math.floor(Math.max(y0, y1, y2)));
    if (minPx > maxPx || minPy > maxPy) return;
    const det = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    if (Math.abs(det) < 1e-9) return;
    const invDet = 1 / det;
    for (let py = minPy; py <= maxPy; py++) {
      const cyP = py + 0.5, row = py * w;
      for (let px = minPx; px <= maxPx; px++) {
        if (mask[row + px]) continue;
        const cxP = px + 0.5;
        const t0 = ((x1 - cxP) * (y2 - cyP) - (y1 - cyP) * (x2 - cxP)) * invDet;
        const t1 = ((x2 - cxP) * (y0 - cyP) - (y2 - cyP) * (x0 - cxP)) * invDet;
        if (t0 >= -1e-4 && t1 >= -1e-4 && 1 - t0 - t1 >= -1e-4) mask[row + px] = 1;
      }
    }
  };
  const fillQuad = (p0x, p0y, p1x, p1y, p2x, p2y, p3x, p3y) => {
    fillTri(p0x, p0y, p1x, p1y, p2x, p2y);
    fillTri(p0x, p0y, p2x, p2y, p3x, p3y);
  };

  const sx = new Float64Array(8), sy = new Float64Array(8);
  const showPX = w0 >= -1e-9, showNX = w0 <= 1e-9;
  const showPY = w1 >= -1e-9, showNY = w1 <= 1e-9;
  const showPZ = w2 >= -1e-9, showNZ = w2 <= 1e-9;
  for (let bi = 0; bi < geom.boxes.length; bi++) {
    const b = geom.boxes[bi];
    const bx0 = b[0] - cx, bx1 = b[1] - cx, by0 = b[2] - cy, by1 = b[3] - cy, bz0 = b[4] - cz, bz1 = b[5] - cz;
    for (let k = 0; k < 8; k++) {
      const dx = (k & 1) ? bx1 : bx0, dy = (k & 2) ? by1 : by0, dz = (k & 4) ? bz1 : bz0;
      sx[k] = halfW + (dx * u0 + dz * u2) * sxScale;
      sy[k] = halfH - (dx * v0 + dy * v1 + dz * v2) * syScale;
    }
    if (showPX) fillQuad(sx[1], sy[1], sx[5], sy[5], sx[7], sy[7], sx[3], sy[3]);
    if (showNX) fillQuad(sx[4], sy[4], sx[0], sy[0], sx[2], sy[2], sx[6], sy[6]);
    if (showPY) fillQuad(sx[2], sy[2], sx[3], sy[3], sx[7], sy[7], sx[6], sy[6]);
    if (showNY) fillQuad(sx[4], sy[4], sx[5], sy[5], sx[1], sy[1], sx[0], sy[0]);
    if (showPZ) fillQuad(sx[5], sy[5], sx[4], sy[4], sx[6], sy[6], sx[7], sy[7]);
    if (showNZ) fillQuad(sx[0], sy[0], sx[1], sy[1], sx[3], sy[3], sx[2], sy[2]);
  }
  return summarizeMask(mask, w, h);
}

function downsampleMask(mask, w, h, maxSide) {
  const longSide = Math.max(w, h);
  if (longSide <= maxSide) return summarizeMask(mask, w, h);
  const scale = maxSide / longSide;
  const cw = Math.max(16, Math.round(w * scale)), ch = Math.max(16, Math.round(h * scale));
  const out = new Uint8Array(cw * ch);
  for (let cy = 0; cy < ch; cy++) {
    const y0 = Math.floor((cy * h) / ch), y1 = Math.max(y0 + 1, Math.floor(((cy + 1) * h) / ch));
    for (let cx = 0; cx < cw; cx++) {
      const x0 = Math.floor((cx * w) / cw), x1 = Math.max(x0 + 1, Math.floor(((cx + 1) * w) / cw));
      let hits = 0, total = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        for (let x = x0; x < x1; x++) { hits += mask[row + x]; total += 1; }
      }
      if (hits * 2 >= total) out[cy * cw + cx] = 1;
    }
  }
  return summarizeMask(out, cw, ch);
}

/* ───────────────────── 3. Photo mask sanity inspection ───────────────────── */

function inspectPhotoMask(mask, w, h, th) {
  const n = w * h;
  if (!mask || typeof mask.length !== 'number' || mask.length !== n) {
    return { valid: false, reasons: ['invalid-mask-buffer'], fgCount: 0, bbox: null, centroid: null };
  }
  let fgCount = 0, minX = w, minY = h, maxX = -1, maxY = -1, sx = 0, sy = 0;
  for (let i = 0; i < n; i++) {
    const v = mask[i];
    if (v !== 0 && v !== 1) return { valid: false, reasons: ['invalid-mask-values'], fgCount: 0, bbox: null, centroid: null };
    if (v === 1) {
      fgCount += 1;
      const x = i % w, y = (i - x) / w;
      sx += x + 0.5; sy += y + 0.5;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
  }
  if (fgCount === 0) return { valid: false, reasons: ['empty-photo-mask'], fgCount: 0, bbox: null, centroid: null };

  const reasons = [];
  if (fgCount < Math.max(th.minMaskPixels, Math.round(n * th.minMaskRatio))) reasons.push('tiny-photo-mask');
  if (fgCount / n > th.maxMaskRatio) reasons.push('overfull-photo-mask');

  let exposedEdges = 0, isolated = 0, largestCc = 0;
  const vis = new Uint8Array(n);
  const queue = new Int32Array(fgCount);
  for (let y = minY; y <= maxY; y++) {
    const row = y * w;
    for (let x = minX; x <= maxX; x++) {
      const idx = row + x;
      if (!mask[idx]) continue;
      let nbrs = 0;
      if (x > 0 && mask[idx - 1]) nbrs++;
      if (x + 1 < w && mask[idx + 1]) nbrs++;
      if (y > 0 && mask[idx - w]) nbrs++;
      if (y + 1 < h && mask[idx + w]) nbrs++;
      exposedEdges += 4 - nbrs;
      if (nbrs <= 1) isolated += 1;
      if (vis[idx]) continue;
      let qh = 0, qt = 0;
      vis[idx] = 1; queue[qt++] = idx;
      while (qh < qt) {
        const cur = queue[qh++], cx = cur % w, cy = (cur - cx) / w;
        if (cx > 0 && mask[cur - 1] && !vis[cur - 1]) { vis[cur - 1] = 1; queue[qt++] = cur - 1; }
        if (cx + 1 < w && mask[cur + 1] && !vis[cur + 1]) { vis[cur + 1] = 1; queue[qt++] = cur + 1; }
        if (cy > 0 && mask[cur - w] && !vis[cur - w]) { vis[cur - w] = 1; queue[qt++] = cur - w; }
        if (cy + 1 < h && mask[cur + w] && !vis[cur + w]) { vis[cur + w] = 1; queue[qt++] = cur + w; }
      }
      if (qt > largestCc) largestCc = qt;
    }
  }

  const largestCcRatio = largestCc / fgCount;
  const isoperimetricRatio = exposedEdges / Math.sqrt(fgCount);
  const isolatedRatio = isolated / fgCount;
  if (largestCcRatio < th.minLargestCcRatio) reasons.push('fragmented-photo-mask');
  if (isoperimetricRatio > th.maxIsoperimetricRatio || isolatedRatio > th.maxIsolatedPixelRatio) reasons.push('noisy-photo-mask');

  return {
    valid: reasons.length === 0, reasons, w, h, mask, fgCount,
    bbox: { minX, minY, maxX, maxY },
    centroid: { x: sx / fgCount, y: sy / fgCount },
    largestCcRatio: roundN(largestCcRatio, 4),
    isoperimetricRatio: roundN(isoperimetricRatio, 2),
    isolatedRatio: roundN(isolatedRatio, 4),
  };
}

/* ───────────── 4. Exact clockwise roll + similarity fit + owner warp ───────────── */

function rotatedModelStats(modelSum, rollDeg) {
  const { w, h, bbox, centroid, rowSpans } = modelSum;
  if (!bbox || !rowSpans?.length) return null;
  const cx = w / 2, cy = h / 2;
  const rad = (rollDeg * Math.PI) / 180;
  const cosR = Math.cos(rad), sinR = Math.sin(rad);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < rowSpans.length; i += 3) {
    const y = rowSpans[i], rMin = rowSpans[i + 1], rMax1 = rowSpans[i + 2] + 1;
    for (let c = 0; c < 4; c++) {
      const dx = ((c & 1) ? rMax1 : rMin) - cx;
      const dy = ((c & 2) ? y + 1 : y) - cy;
      const px = cx + cosR * dx - sinR * dy;
      const py = cy + sinR * dx + cosR * dy;
      if (px < x0) x0 = px; if (px > x1) x1 = px;
      if (py < y0) y0 = py; if (py > y1) y1 = py;
    }
  }
  if (x1 < x0) return null;
  const dcx = centroid.x - cx, dcy = centroid.y - cy;
  return { x0, y0, x1, y1, rcx: cx + cosR * dcx - sinR * dcy, rcy: cy + sinR * dcx + cosR * dcy, cosR, sinR };
}

function evalSimilarity(photoSum, modelSum, rotStats, { scale, dx, dy, roll }) {
  const { w, h, mask: pMask, fgCount: pFg } = photoSum;
  const { mask: mMask, fgCount: mFg } = modelSum;
  if (!pFg || !mFg || !(scale > 1e-6)) {
    return { iou: 0, precision: 0, recall: 0, clippedRatio: 1, inFrameModelFg: 0, totalModelFg: 0, scale, dx, dy, roll };
  }
  const cx = w / 2, cy = h / 2, cosR = rotStats.cosR, sinR = rotStats.sinR, invS = 1 / scale;
  const wx0 = Math.max(0, Math.floor(rotStats.x0 * scale + dx) - 1);
  const wx1 = Math.min(w - 1, Math.ceil(rotStats.x1 * scale + dx) + 1);
  const wy0 = Math.max(0, Math.floor(rotStats.y0 * scale + dy) - 1);
  const wy1 = Math.min(h - 1, Math.ceil(rotStats.y1 * scale + dy) + 1);

  const ux = cosR * invS, vx = sinR * invS, uy = -sinR * invS, vy = cosR * invS;
  const rx0 = (0.5 - dx) * invS - cx, ry0 = (0.5 - dy) * invS - cy;
  const sxBase = cx + cosR * rx0 + sinR * ry0;
  const syBase = cy - sinR * rx0 + cosR * ry0;

  let inter = 0, inFrameModelFg = 0;
  if (wx0 <= wx1 && wy0 <= wy1) {
    for (let y = wy0; y <= wy1; y++) {
      let sxF = sxBase + wx0 * ux + y * vx, syF = syBase + wx0 * uy + y * vy;
      const row = y * w;
      for (let x = wx0; x <= wx1; x++) {
        const sx = Math.floor(sxF), sy = Math.floor(syF);
        if (sx >= 0 && sx < w && sy >= 0 && sy < h && mMask[sy * w + sx]) {
          inFrameModelFg += 1;
          if (pMask[row + x]) inter += 1;
        }
        sxF += ux; syF += uy;
      }
    }
  }

  const totalModelFg = Math.max(inFrameModelFg, Math.round(mFg * scale * scale));
  const union = pFg + totalModelFg - inter;
  return {
    iou: union > 0 ? inter / union : 0,
    precision: totalModelFg > 0 ? inter / totalModelFg : 0,
    recall: pFg > 0 ? inter / pFg : 0,
    clippedRatio: totalModelFg > 0 ? Math.max(0, totalModelFg - inFrameModelFg) / totalModelFg : 1,
    inFrameModelFg, totalModelFg, scale, dx, dy, roll,
  };
}

function computeBaselineFit(photoSum, modelSum, roll, th) {
  const rotStats = rotatedModelStats(modelSum, roll);
  if (!rotStats || !photoSum.bbox) return null;
  const rw = Math.max(1e-6, rotStats.x1 - rotStats.x0), rh = Math.max(1e-6, rotStats.y1 - rotStats.y0);
  const fw = photoSum.bbox.maxX - photoSum.bbox.minX + 1, fh = photoSum.bbox.maxY - photoSum.bbox.minY + 1;
  const scale = clamp(Math.min(fw / rw, fh / rh), th.minScale, th.maxScale);
  const dx = photoSum.bbox.minX + (fw - rw * scale) / 2 - rotStats.x0 * scale;
  const dy = photoSum.bbox.minY + (fh - rh * scale) / 2 - rotStats.y0 * scale;
  return { ...evalSimilarity(photoSum, modelSum, rotStats, { scale, dx, dy, roll }), aspectSim: aspectSim(fw / fh, rw / rh) };
}

function fit2DForRoll(photoSum, modelSum, roll, th, { fine = false } = {}) {
  const rotStats = rotatedModelStats(modelSum, roll);
  if (!rotStats || !photoSum.bbox) return null;
  const rw = Math.max(1e-6, rotStats.x1 - rotStats.x0), rh = Math.max(1e-6, rotStats.y1 - rotStats.y0);
  const fw = photoSum.bbox.maxX - photoSum.bbox.minX + 1, fh = photoSum.bbox.maxY - photoSum.bbox.minY + 1;
  const aSim = aspectSim(fw / fh, rw / rh);

  const sMin = Math.min(fw / rw, fh / rh);
  const sArea = Math.sqrt(photoSum.fgCount / Math.max(1, modelSum.fgCount));
  const sGeom = Math.sqrt((fw / rw) * (fh / rh));
  const scaleLo = Math.max(th.minScale, Math.min(sMin, sArea) * (1 - th.maxScaleDriftRatio));
  const scaleHi = Math.min(th.maxScale, Math.max(scaleLo, Math.max(sMin, sArea, Math.min(sGeom, sArea * 1.15)) * (1 + th.maxScaleDriftRatio)));

  const bboxSeed = (s) => {
    const sc = clamp(s, scaleLo, scaleHi);
    return { scale: sc, dx: photoSum.bbox.minX + (fw - rw * sc) / 2 - rotStats.x0 * sc, dy: photoSum.bbox.minY + (fh - rh * sc) / 2 - rotStats.y0 * sc, roll };
  };
  const centSeed = (s) => {
    const sc = clamp(s, scaleLo, scaleHi);
    return { scale: sc, dx: photoSum.centroid.x - rotStats.rcx * sc, dy: photoSum.centroid.y - rotStats.rcy * sc, roll };
  };

  let best = null;
  for (const seed of [bboxSeed(sMin), bboxSeed(sArea), centSeed(sArea), centSeed(sGeom)]) {
    const ev = evalSimilarity(photoSum, modelSum, rotStats, seed);
    if (!best || ev.iou > best.iou + 1e-9) best = ev;
  }

  const baseDx = best.dx, baseDy = best.dy;
  const maxShift = Math.max(fine ? 12 : 8, Math.round(0.18 * Math.max(fw, fh)));
  const pcx = photoSum.centroid.x, pcy = photoSum.centroid.y;
  const shiftSteps = fine ? [4, 2, 1, 0.5] : [3, 1.5];
  const scaleSteps = fine ? [0.06, 0.025, 0.01, 0.004] : [0.06, 0.025];

  const tryCand = (cand) => {
    const ev = evalSimilarity(photoSum, modelSum, rotStats, cand);
    if (ev.iou > best.iou + 1e-7) { best = ev; return true; }
    return false;
  };

  for (let pass = 0; pass < shiftSteps.length; pass++) {
    const ds = shiftSteps[pass], sr = scaleSteps[Math.min(pass, scaleSteps.length - 1)];
    for (let iter = 0; iter < 2; iter++) {
      let improved = false;
      for (const dir of [-1, 1]) {
        const ndx = best.dx + dir * ds;
        if (Math.abs(ndx - baseDx) <= maxShift && tryCand({ scale: best.scale, dx: ndx, dy: best.dy, roll })) { improved = true; break; }
      }
      for (const dir of [-1, 1]) {
        const ndy = best.dy + dir * ds;
        if (Math.abs(ndy - baseDy) <= maxShift && tryCand({ scale: best.scale, dx: best.dx, dy: ndy, roll })) { improved = true; break; }
      }
      for (const mul of [1 + sr, 1 - sr]) {
        const ns = clamp(best.scale * mul, scaleLo, scaleHi);
        if (Math.abs(ns - best.scale) < 1e-6) continue;
        const ratio = ns / best.scale;
        const ndx = pcx - (pcx - best.dx) * ratio, ndy = pcy - (pcy - best.dy) * ratio;
        if (Math.abs(ndx - baseDx) <= maxShift * 1.5 && Math.abs(ndy - baseDy) <= maxShift * 1.5 && tryCand({ scale: ns, dx: ndx, dy: ndy, roll })) {
          improved = true; break;
        }
      }
      if (!improved) break;
    }
  }
  if (1 >= scaleLo && 1 <= scaleHi) {
    const idCand = { scale: 1, dx: 0, dy: 0, roll };
    const evId = evalSimilarity(photoSum, modelSum, rotStats, idCand);
    if (evId.iou > best.iou + 1e-9) best = evId;
  }
  return { ...best, aspectSim: aSim, rotStats };
}

/**
 * Exact inverse-lookup warp parameters matching `warpOwnersExact` bit-for-bit.
 * Maps photo pixel `(x, y)` (center `x + 0.5, y + 0.5`) to raster coordinates
 * `(sxF, syF) = (sxBase + x * ux + y * vx, syBase + x * uy + y * vy)` and
 * exposes `{ cx, cy, cosR, sinR, scale, dx, dy, roll }` for the exact forward map.
 */
export function buildWarpTransformStep(w, h, transform) {
  const { scale, dx, dy, roll } = transform;
  const cx = w / 2, cy = h / 2, rad = (roll * Math.PI) / 180;
  const cosR = Math.cos(rad), sinR = Math.sin(rad), invS = 1 / scale;
  const ux = cosR * invS, vx = sinR * invS, uy = -sinR * invS, vy = cosR * invS;
  const rx0 = (0.5 - dx) * invS - cx, ry0 = (0.5 - dy) * invS - cy;
  const sxBase = cx + cosR * rx0 + sinR * ry0, syBase = cy - sinR * rx0 + cosR * ry0;
  return { cx, cy, cosR, sinR, scale, dx, dy, roll, ux, vx, uy, vy, sxBase, syBase };
}

function warpOwnersExact(rasterOwners, rasterMask, rasterFg, photoSum, transform) {
  const { w, h, mask: pMask, fgCount: pFg } = photoSum;
  const { scale } = transform;
  const owners = new Int32Array(w * h).fill(-1);
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, transform);

  let inter = 0, inFrameModelFg = 0, minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx, syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(sxF), sy = Math.floor(syF);
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
        const idx = sy * w + sx;
        owners[row + x] = rasterOwners[idx];
        if (rasterMask[idx]) {
          inFrameModelFg += 1;
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
          if (pMask[row + x]) inter += 1;
        }
      }
      sxF += ux; syF += uy;
    }
  }

  const totalModelFg = Math.max(inFrameModelFg, Math.round(rasterFg * scale * scale));
  const union = pFg + totalModelFg - inter;
  const pW = photoSum.bbox ? photoSum.bbox.maxX - photoSum.bbox.minX + 1 : 0;
  const pH = photoSum.bbox ? photoSum.bbox.maxY - photoSum.bbox.minY + 1 : 0;
  const mW = maxX >= minX ? maxX - minX + 1 : 0, mH = maxY >= minY ? maxY - minY + 1 : 0;
  return {
    owners,
    iou: union > 0 ? inter / union : 0,
    precision: totalModelFg > 0 ? inter / totalModelFg : 0,
    recall: pFg > 0 ? inter / pFg : 0,
    clippedRatio: totalModelFg > 0 ? Math.max(0, totalModelFg - inFrameModelFg) / totalModelFg : 1,
    aspectSim: pW && pH && mW && mH ? aspectSim(pW / pH, mW / mH) : 0,
    inFrameModelFg, totalModelFg,
  };
}

/**
 * Compare instance-owner correspondence between an already-warped owner grid
 * `ownersA` and a competing similarity transform `transformB` over the same
 * unwarped `rasterOwners`. Detects whether a competing in-plane symmetry fit
 * swaps pixel ownership between distinct model instances (without ever reading
 * part colors or photo RGBA).
 */
function compareOwnersUnderTransform(ownersA, rasterOwners, w, h, transformB, numParts) {
  const { scale, dx, dy, roll } = transformB;
  const cx = w / 2, cy = h / 2, rad = (roll * Math.PI) / 180;
  const cosR = Math.cos(rad), sinR = Math.sin(rad), invS = 1 / scale;
  const ux = cosR * invS, vx = sinR * invS, uy = -sinR * invS, vy = cosR * invS;
  const rx0 = (0.5 - dx) * invS - cx, ry0 = (0.5 - dy) * invS - cy;
  const sxBase = cx + cosR * rx0 + sinR * ry0, syBase = cy - sinR * rx0 + cosR * ry0;

  const partTotalA = new Int32Array(numParts);
  const partSwapped = new Int32Array(numParts);
  let sharedUnique = 0, swappedUnique = 0;

  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx, syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const a = ownersA[row + x];
      if (a >= 0) {
        partTotalA[a] += 1;
        const sx = Math.floor(sxF), sy = Math.floor(syF);
        const b = (sx >= 0 && sx < w && sy >= 0 && sy < h) ? rasterOwners[sy * w + sx] : -1;
        if (b >= 0) {
          sharedUnique += 1;
          if (b !== a) { swappedUnique += 1; partSwapped[a] += 1; }
        } else if (b === -2) {
          partSwapped[a] += 1;
        }
      }
      sxF += ux; syF += uy;
    }
  }

  const swappedPartIndices = [];
  for (let k = 0; k < numParts; k++) {
    if (partTotalA[k] >= 4 && partSwapped[k] >= 4 && partSwapped[k] / partTotalA[k] >= 0.2) {
      swappedPartIndices.push(k);
    }
  }
  const swapRatio = sharedUnique > 0 ? swappedUnique / sharedUnique : 0;
  return {
    swapsOwnership: swappedPartIndices.length > 0 || (sharedUnique >= 8 && swapRatio >= 0.05),
    swapRatio: roundN(swapRatio, 4),
    swappedUnique,
    sharedUnique,
    swappedPartIndices,
  };
}

/* ───────────── 5. Per-view roll search (locked / exterior / top-bottom) ───────────── */

function pickDistinctPeaks(samples, minSepDeg, maxPeaks, isCircular) {
  const sorted = samples.slice().sort((a, b) => (b.iou - a.iou) || (Math.abs(a.delta) - Math.abs(b.delta)));
  const peaks = [];
  for (const s of sorted) {
    const dist = (p) => (isCircular ? Math.abs(angleDiffDeg(s.roll, p.roll)) : Math.abs(s.roll - p.roll));
    if (!peaks.some((p) => dist(p) < minSepDeg)) {
      peaks.push(s);
      if (peaks.length >= maxPeaks) break;
    }
  }
  return peaks;
}

/** Strongest genuine competing local peak separated from `bestDelta` by >= minSepDeg AND a valley. */
function findCompetingLocalPeak(samples, bestDelta, minSepDeg, valleyDip = 0.004) {
  const curve = samples.slice().sort((a, b) => a.delta - b.delta);
  let bestComp = null;
  for (let i = 0; i < curve.length; i++) {
    const cur = curve[i];
    if (Math.abs(cur.delta - bestDelta) < minSepDeg) continue;
    if ((i > 0 && cur.score < curve[i - 1].score - 1e-7) || (i + 1 < curve.length && cur.score < curve[i + 1].score - 1e-7)) continue;
    const lo = Math.min(cur.delta, bestDelta), hi = Math.max(cur.delta, bestDelta);
    let minBetween = Infinity;
    for (const pt of curve) if (pt.delta > lo + 1e-6 && pt.delta < hi - 1e-6 && pt.score < minBetween) minBetween = pt.score;
    if (minBetween < cur.score - valleyDip && (!bestComp || cur.score > bestComp.score + 1e-7)) bestComp = cur;
  }
  return bestComp;
}

function refineExteriorRoll(photoSum, modelSum, declaredRoll, rollLocked, th, { fine = false } = {}) {
  const zeroFit = fit2DForRoll(photoSum, modelSum, declaredRoll, th, { fine });
  if (!zeroFit) return null;
  if (rollLocked) return { best: zeroFit, roll: declaredRoll, deltaRoll: 0, rollApplied: false, ambiguity: { ...NO_AMBIGUITY } };

  const maxR = th.maxExteriorRollDeg, step = fine ? 4 : 5, samples = [];
  for (let d = -maxR; d <= maxR; d += step) {
    const fit = d === 0 ? zeroFit : fit2DForRoll(photoSum, modelSum, declaredRoll + d, th, { fine: false });
    if (fit) samples.push({ roll: declaredRoll + d, delta: d, fit, iou: fit.iou });
  }
  let bestSample = samples.reduce((a, b) => (b.iou > a.iou + 1e-9 || (Math.abs(b.iou - a.iou) <= 1e-9 && Math.abs(b.delta) < Math.abs(a.delta)) ? b : a));

  if (fine) {
    let centerDelta = bestSample.delta;
    let bestFit = centerDelta === 0 ? zeroFit : fit2DForRoll(photoSum, modelSum, declaredRoll + centerDelta, th, { fine: true });
    for (const st of [2, 1, 0.5]) {
      for (const dir of [-1, 1]) {
        const nd = clamp(centerDelta + dir * st, -maxR, maxR);
        if (Math.abs(nd - centerDelta) < 1e-6) continue;
        const fit = fit2DForRoll(photoSum, modelSum, declaredRoll + nd, th, { fine: true });
        if (fit && fit.iou > bestFit.iou + 1e-7) { bestFit = fit; centerDelta = nd; }
      }
    }
    bestSample = { roll: declaredRoll + centerDelta, delta: centerDelta, fit: bestFit, iou: bestFit.iou };
  }

  if (bestSample.iou - zeroFit.iou < th.rollMinGain) {
    return { best: zeroFit, roll: declaredRoll, deltaRoll: 0, rollApplied: false, ambiguity: { checked: true, ambiguous: false, symmetricToDeclared: false, competingModes: [] } };
  }

  const compPeak = findCompetingLocalPeak(samples.map((s) => ({ delta: s.delta, score: s.iou, roll: s.roll })), bestSample.delta, th.yawPeakMinSepDeg);
  const competing = compPeak && compPeak.score >= bestSample.iou - th.commonYawAmbiguityMargin
    ? [{ roll: roundN(normAz(compPeak.roll), 2), delta: roundN(compPeak.delta, 2), iou: roundN(compPeak.score, 4) }]
    : [];
  const ambiguous = Math.abs(bestSample.delta) >= th.yawPeakMinSepDeg && competing.length > 0;
  return {
    best: bestSample.fit,
    roll: Math.abs(bestSample.delta) <= 1e-6 ? declaredRoll : roundN(normAz(bestSample.roll), 2),
    deltaRoll: roundN(bestSample.delta, 2),
    rollApplied: !ambiguous && Math.abs(bestSample.delta) > 1e-6,
    ambiguity: { checked: true, ambiguous, symmetricToDeclared: false, competingModes: competing },
  };
}

function alignTopBottomRoll(coarsePhoto, coarseModel, fullPhoto, fullModel, declaredRoll, rollLocked, th) {
  const zeroFull = fit2DForRoll(fullPhoto, fullModel, declaredRoll, th, { fine: true });
  if (!zeroFull) return null;
  if (rollLocked) return { best: zeroFull, roll: declaredRoll, deltaRoll: 0, rollApplied: false, ambiguity: { ...NO_AMBIGUITY } };

  const coarseSamples = [];
  for (let offset = 0; offset < 360; offset += 12) {
    const r = normAz(declaredRoll + offset);
    const fit = fit2DForRoll(coarsePhoto, coarseModel, r, th, { fine: false });
    if (fit) coarseSamples.push({ roll: r, delta: angleDiffDeg(r, declaredRoll), iou: fit.iou });
  }
  const coarsePeaks = pickDistinctPeaks(coarseSamples, th.inPlanePeakMinSepDeg, 4, true);
  if (!coarsePeaks.some((p) => Math.abs(angleDiffDeg(p.roll, declaredRoll)) < th.inPlanePeakMinSepDeg)) {
    coarsePeaks.push({ roll: declaredRoll, delta: 0, iou: zeroFull.iou });
  }

  const refinedPeaks = [];
  for (const peak of coarsePeaks) {
    let bestRoll = peak.roll;
    let bestFit = Math.abs(angleDiffDeg(bestRoll, declaredRoll)) < 1e-6
      ? zeroFull
      : fit2DForRoll(fullPhoto, fullModel, bestRoll, th, { fine: true });
    if (!bestFit) continue;
    for (const st of [6, 3, 1.5, 0.5]) {
      let curBest = bestFit, curRoll = bestRoll;
      for (const dir of [-1, 1]) {
        const candRoll = normAz(bestRoll + dir * st);
        const fit = fit2DForRoll(fullPhoto, fullModel, candRoll, th, { fine: true });
        if (fit && fit.iou > curBest.iou + 1e-7) { curBest = fit; curRoll = candRoll; }
      }
      bestFit = curBest; bestRoll = curRoll;
    }
    const existing = refinedPeaks.find((p) => Math.abs(angleDiffDeg(p.roll, bestRoll)) < th.inPlanePeakMinSepDeg);
    if (existing) {
      if (bestFit.iou > existing.iou + 1e-7) Object.assign(existing, { roll: bestRoll, delta: angleDiffDeg(bestRoll, declaredRoll), fit: bestFit, iou: bestFit.iou });
    } else {
      refinedPeaks.push({ roll: bestRoll, delta: angleDiffDeg(bestRoll, declaredRoll), fit: bestFit, iou: bestFit.iou });
    }
  }

  refinedPeaks.sort((a, b) => (b.iou - a.iou) || (Math.abs(a.delta) - Math.abs(b.delta)));
  const bestPeak = refinedPeaks[0];
  if (!bestPeak) return null;

  const useDeclared = bestPeak.iou - zeroFull.iou < th.rollMinGain;
  const chosenFit = useDeclared ? zeroFull : bestPeak.fit;
  const chosenRoll = useDeclared
    ? declaredRoll
    : (Math.abs(bestPeak.delta) <= 1e-6 ? declaredRoll : roundN(bestPeak.roll, 2));
  const chosenDelta = useDeclared ? 0 : roundN(bestPeak.delta, 2);
  const sameBasin = useDeclared || Math.abs(angleDiffDeg(bestPeak.roll, declaredRoll)) < th.inPlanePeakMinSepDeg;

  const competingPeaks = refinedPeaks.filter(
    (p) => Math.abs(angleDiffDeg(p.roll, chosenRoll)) >= th.inPlanePeakMinSepDeg
      && p.iou >= chosenFit.iou - th.inPlaneAmbiguityMargin,
  );
  const competing = competingPeaks.map((p) => ({ roll: roundN(p.roll, 2), delta: roundN(p.delta, 2), iou: roundN(p.iou, 4) }));
  const competingFits = competingPeaks.map((p) => ({
    scale: roundN(p.fit.scale, 6), dx: roundN(p.fit.dx, 4), dy: roundN(p.fit.dy, 4), roll: roundN(p.roll, 2),
  }));

  if (!sameBasin && competing.length > 0) {
    return {
      best: chosenFit, roll: chosenRoll, deltaRoll: chosenDelta, rollApplied: false, competingFits,
      ambiguity: {
        checked: true, ambiguous: true, symmetricToDeclared: false,
        bestMode: { roll: chosenRoll, delta: chosenDelta, iou: roundN(bestPeak.iou, 4) },
        competingModes: competing,
      },
    };
  }
  return {
    best: chosenFit,
    roll: chosenRoll,
    deltaRoll: chosenDelta,
    rollApplied: Math.abs(chosenDelta) > 1e-6,
    competingFits,
    ambiguity: { checked: true, ambiguous: false, symmetricToDeclared: competing.length > 0, competingModes: competing },
  };
}

/* ───────────── 6. Multi-view global common yaw search (exterior) ───────────── */

function searchCommonExteriorYaw(geom, votingFrames, th) {
  const mk = (o) => ({ deltaAz: 0, applied: false, reason: 'declared-pose-default', gain: 0, ambiguous: false, conflict: false, candidates: [], ...o });
  if (!votingFrames.length) return mk({ reason: 'no-exterior-frames' });

  const maxY = th.maxCommonYawDeg, cacheCoarse = new Map();
  const evalAt = (deltaAz, tier) => {
    const perFrame = [];
    let sum = 0;
    for (const vf of votingFrames) {
      const target = vf[tier];
      const mSum = rasterizeSilhouette(geom, normAz(vf.az + deltaAz), vf.el, target.w, target.h, REGISTER_PAD);
      const r = refineExteriorRoll(target, mSum, vf.roll, vf.rollLocked, th, { fine: false });
      const iou = r ? r.best.iou : 0;
      perFrame.push(iou); sum += iou;
    }
    const sorted = perFrame.slice().sort((a, b) => a - b);
    return { deltaAz, meanIoU: sum / votingFrames.length, medianIoU: sorted[Math.floor(sorted.length / 2)], perFrame };
  };
  const evalCoarse = (d) => {
    const key = roundN(clamp(d, -maxY, maxY), 2);
    if (!cacheCoarse.has(key)) cacheCoarse.set(key, evalAt(key, 'coarse'));
    return cacheCoarse.get(key);
  };

  const coarseList = [];
  for (let d = -maxY; d <= maxY; d += th.commonYawCoarseStep) coarseList.push(evalCoarse(d));
  const fineCenters = new Set(pickDistinctPeaks(coarseList.map((c) => ({ roll: c.deltaAz, delta: c.deltaAz, iou: c.meanIoU })), th.yawPeakMinSepDeg, 3, false).map((p) => p.delta));
  fineCenters.add(0);
  for (const c of fineCenters) { evalCoarse(c - 2); evalCoarse(c + 2); }

  const sortByScore = (arr) => arr.sort((a, b) => (b.meanIoU - a.meanIoU) || (Math.abs(a.deltaAz) - Math.abs(b.deltaAz)));
  const top2 = pickDistinctPeaks(sortByScore(Array.from(cacheCoarse.values())).map((c) => ({ roll: c.deltaAz, delta: c.deltaAz, iou: c.meanIoU })), th.yawPeakMinSepDeg, 2, false);
  for (const p of top2) { evalCoarse(p.delta - 1); evalCoarse(p.delta + 1); }

  const ranked = sortByScore(Array.from(cacheCoarse.values()));
  const bestCoarse = ranked[0];
  const compLocal = findCompetingLocalPeak(ranked.map((c) => ({ delta: c.deltaAz, score: c.meanIoU, raw: c })), bestCoarse.deltaAz, th.yawPeakMinSepDeg);
  const distinctComp = compLocal ? compLocal.raw : null;

  const verifySet = new Set([0]);
  for (let off = -3; off <= 3; off++) verifySet.add(roundN(clamp(bestCoarse.deltaAz + off, -maxY, maxY), 2));
  if (distinctComp) verifySet.add(distinctComp.deltaAz);

  const verified = new Map();
  for (const d of verifySet) verified.set(d, evalAt(d, 'verify'));
  const vZero = verified.get(0);
  let vBest = verified.get(bestCoarse.deltaAz);
  for (let off = -3; off <= 3; off++) {
    const cand = verified.get(roundN(clamp(bestCoarse.deltaAz + off, -maxY, maxY), 2));
    if (cand && (cand.meanIoU > vBest.meanIoU + 1e-7 || (Math.abs(cand.meanIoU - vBest.meanIoU) <= 1e-7 && Math.abs(cand.deltaAz) < Math.abs(vBest.deltaAz)))) {
      vBest = cand;
    }
  }
  const vComp = distinctComp && Math.abs(distinctComp.deltaAz - vBest.deltaAz) >= th.yawPeakMinSepDeg ? verified.get(distinctComp.deltaAz) : null;
  const candidates = ranked.slice(0, 5).map((c) => ({ deltaAz: c.deltaAz, meanIoU: roundN(c.meanIoU, 4), medianIoU: roundN(c.medianIoU, 4), evaluated: votingFrames.length }));

  const gain = vBest.meanIoU - vZero.meanIoU;
  if (Math.abs(vBest.deltaAz) < 1e-6 || gain < th.commonYawMinGain) return mk({ gain: roundN(Math.max(0, gain), 4), candidates });
  if (vBest.meanIoU < th.commonYawMinBestMean) return mk({ reason: 'weak-evidence', gain: roundN(gain, 4), candidates });
  if (vComp && vComp.meanIoU >= vBest.meanIoU - th.commonYawAmbiguityMargin) {
    return mk({ reason: 'ambiguous-common-yaw', gain: roundN(gain, 4), ambiguous: true, competingDeltaAz: vComp.deltaAz, candidates });
  }

  if (votingFrames.length >= 2) {
    let improved = 0, degraded = 0, worstDrop = 0, maxFrameRegret = 0, regretConflict = false;
    for (let i = 0; i < votingFrames.length; i++) {
      const diff = vBest.perFrame[i] - vZero.perFrame[i];
      if (diff > 0.005) improved += 1;
      if (diff < -0.02) degraded += 1;
      if (diff < worstDrop) worstDrop = diff;
      let ownBestIou = -1, ownBestDelta = 0;
      for (const entry of ranked) if (entry.perFrame[i] > ownBestIou + 1e-7) { ownBestIou = entry.perFrame[i]; ownBestDelta = entry.deltaAz; }
      const regret = ownBestIou - (cacheCoarse.get(vBest.deltaAz)?.perFrame[i] ?? vBest.perFrame[i]);
      if (regret > maxFrameRegret) maxFrameRegret = regret;
      if (regret > th.commonYawMaxFrameRegret && Math.abs(ownBestDelta - vBest.deltaAz) >= th.commonYawConflictMinSepDeg) regretConflict = true;
    }
    if (worstDrop < -th.commonYawMaxSingleRegression || degraded >= improved || regretConflict) {
      return mk({ reason: 'conflicting-exterior-yaw', gain: roundN(gain, 4), conflict: true, worstSingleRegression: roundN(worstDrop, 4), maxFrameRegret: roundN(maxFrameRegret, 4), candidates });
    }
  }
  return mk({ deltaAz: vBest.deltaAz, applied: true, reason: 'adopted-common-yaw', gain: roundN(gain, 4), candidates });
}

/* ───────────────────── 7. Public entry point: registerViews ───────────────────── */

function makeStats(o = {}) {
  return {
    totalFrames: 0, registered: 0, uncertain: 0, exteriorFrames: 0, independentExteriorFrames: 0,
    duplicateFrames: 0, topBottomFrames: 0, commonYawDelta: 0, commonYawApplied: false,
    commonYawReason: 'declared-pose-default', commonYawGain: 0, commonYawAmbiguous: false,
    commonYawConflict: false, commonYawCandidates: [], modelParts: 0, rasterizableParts: 0,
    missingGeometryParts: 0, meanIoU: 0, meanInitialIoU: 0, ...o,
  };
}

function makeUncertainView(frame, reasons, extra = {}) {
  const w = Number.isInteger(frame?.w) && frame.w > 0 ? frame.w : 0;
  const h = Number.isInteger(frame?.h) && frame.h > 0 ? frame.h : 0;
  return {
    photoId: typeof frame?.photoId === 'string' ? frame.photoId : '',
    sha256: typeof frame?.sha256 === 'string' ? frame.sha256 : '',
    kind: typeof frame?.kind === 'string' ? frame.kind : 'unknown',
    w, h, status: 'uncertain', reasons: reasons.slice(),
    pose: { az: isFiniteNum(frame?.az) ? normAz(frame.az) : 0, el: isFiniteNum(frame?.el) ? frame.el : 0, roll: isFiniteNum(frame?.roll) ? cleanZero(frame.roll) : 0 },
    iou: roundN(extra.iou ?? 0, 4), initialIoU: roundN(extra.initialIoU ?? 0, 4),
    transform: null, owners: new Int32Array(w * h).fill(-1), ids: [],
    diagnostics: extra.diagnostics ?? { deltas: { az: 0, el: 0, roll: 0 }, fit: null, ambiguity: { ...NO_AMBIGUITY }, duplicateOf: extra.duplicateOf ?? null },
  };
}

function masksEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Deterministic multi-view global camera registration and occlusion-respecting
 * owner reprojection.
 *
 * @param {object} model `.brick.json` model object (read-only)
 * @param {object} catalog parts catalog `{ parts }` or raw parts map (read-only)
 * @param {Array<object>} frames normalized input frames from loader
 * @param {object} [opts] optional threshold overrides
 * @returns {{ ok:boolean, errors:Array, warnings:Array, stats:object, views:Array }}
 */
export function registerViews(model, catalog, frames, opts = {}) {
  const th = { ...REGISTRATION_THRESHOLDS, ...(opts?.thresholds || {}) };
  const errors = [];
  const warnings = [];

  if (!model || typeof model !== 'object' || Array.isArray(model) || !Array.isArray(model.parts)) {
    errors.push({ code: 'invalid-model', msg: 'model 必须是包含 parts 数组的对象' });
  }
  const catalogParts = resolveCatalogParts(catalog);
  if (!catalogParts) errors.push({ code: 'invalid-catalog', msg: 'catalog 缺少可用的 parts 表' });
  if (!Array.isArray(frames)) errors.push({ code: 'invalid-frames', msg: 'frames 必须是数组' });

  const safeFrames = Array.isArray(frames) ? frames : [];
  if (errors.length) {
    return {
      ok: false, errors, warnings,
      stats: makeStats({ totalFrames: safeFrames.length, uncertain: safeFrames.length, commonYawReason: 'aborted-invalid-input', modelParts: Array.isArray(model?.parts) ? model.parts.length : 0 }),
      views: safeFrames.map((f) => makeUncertainView(f, [errors[0].code])),
    };
  }

  const geom = collectModelGeometry(model, catalogParts);
  if (geom.issues.length) for (const iss of geom.issues) errors.push(iss);
  else if (geom.rasterizableParts === 0) errors.push({ code: 'empty-model-geometry', msg: '模型没有任何可栅格化的实体零件' });
  if (errors.length) {
    return {
      ok: false, errors, warnings,
      stats: makeStats({ totalFrames: safeFrames.length, uncertain: safeFrames.length, commonYawReason: 'aborted-incomplete-geometry', modelParts: model.parts.length, rasterizableParts: geom.rasterizableParts, missingGeometryParts: geom.issues.length }),
      views: safeFrames.map((f) => makeUncertainView(f, [errors[0].code])),
    };
  }

  // Step 1: Pre-validate frames & track SHA-256 deduplication
  const prepared = [];
  const firstBySha = new Map();
  const conflictingShas = new Set();
  let duplicateFrames = 0;

  for (let i = 0; i < safeFrames.length; i++) {
    const f = safeFrames[i];
    const preReasons = [];
    if (!f || typeof f !== 'object') { prepared.push({ index: i, frame: {}, valid: false, reasons: ['invalid-frame'] }); continue; }
    const { w, h } = f;
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < th.minResolution || h < th.minResolution || w > th.maxResolution || h > th.maxResolution || w * h > th.maxPixels) {
      preReasons.push('invalid-frame-dimensions');
    }
    if (!VALID_KINDS.has(f.kind)) preReasons.push('unsupported-view-kind');
    if (f.degraded === true) preReasons.push('degraded-frame');
    const roll = f.roll === undefined || f.roll === null ? 0 : f.roll;
    if (!isFiniteNum(f.az) || !isFiniteNum(f.el) || !isFiniteNum(roll)) preReasons.push('invalid-camera-pose');

    let maskInfo = null;
    if (!preReasons.includes('invalid-frame-dimensions')) {
      maskInfo = inspectPhotoMask(f.mask, w, h, th);
      if (!maskInfo.valid) preReasons.push(...maskInfo.reasons);
    }

    const sha = typeof f.sha256 === 'string' ? f.sha256.trim().toLowerCase() : '';
    let duplicateOf = null;
    if (sha) {
      if (firstBySha.has(sha)) {
        duplicateFrames += 1;
        const first = firstBySha.get(sha);
        duplicateOf = first.frame.photoId ?? '';
        warnings.push({ code: 'duplicate-photo-sha', photoId: f.photoId, msg: `照片 ${f.photoId} 与 ${duplicateOf} 共享相同 sha256，不作为独立视角重复计权` });
        if (isFiniteNum(f.az) && isFiniteNum(first.frame.az) && (f.kind !== first.frame.kind || Math.abs(angleDiffDeg(f.az, first.frame.az)) > 5 || Math.abs(f.el - first.frame.el) > 5)) {
          conflictingShas.add(sha);
          warnings.push({ code: 'conflicting-duplicate-sha', photoId: f.photoId, msg: `相同 sha256 的重复帧 ${f.photoId} 与 ${duplicateOf} 声明机位冲突，已排除出全局偏航投票` });
        }
      } else {
        firstBySha.set(sha, { index: i, frame: f });
      }
    }

    if (preReasons.length) {
      warnings.push({ code: preReasons[0], photoId: f.photoId, msg: `视角 ${f.photoId ?? i} 未通过配准前检（${preReasons.join(', ')}），标记为 uncertain` });
      prepared.push({ index: i, frame: f, sha, valid: false, reasons: preReasons, duplicateOf });
      continue;
    }
    prepared.push({
      index: i, frame: f, sha, valid: true, reasons: [], duplicateOf,
      az: normAz(f.az), el: f.el, roll: cleanZero(roll), rollLocked: f.rollLocked === true,
      photoSum: maskInfo, coarse: downsampleMask(f.mask, w, h, COARSE_MAX_SIDE), verify: downsampleMask(f.mask, w, h, VERIFY_MAX_SIDE),
    });
  }

  // Step 2: Deduplicated exterior common yaw search
  const votingExterior = [];
  const seenVotingSha = new Set();
  let exteriorFrames = 0, topBottomFrames = 0;
  for (const p of prepared) {
    if (!p.valid) continue;
    if (p.frame.kind === 'exterior') {
      exteriorFrames += 1;
      if (p.sha && (conflictingShas.has(p.sha) || seenVotingSha.has(p.sha))) continue;
      if (p.sha) seenVotingSha.add(p.sha);
      votingExterior.push(p);
    } else {
      topBottomFrames += 1;
    }
  }

  const commonYaw = searchCommonExteriorYaw(geom, votingExterior, th);
  if (commonYaw.ambiguous) warnings.push({ code: 'ambiguous-common-yaw', msg: `外景全局偏航偏置存在近似并列峰（竞争偏航 ${commonYaw.competingDeltaAz}°），保持声明方位角` });
  if (commonYaw.conflict) warnings.push({ code: 'conflicting-exterior-yaw', msg: `外景多视角对全局偏航偏置存在冲突（单视角最大回退 ${commonYaw.worstSingleRegression}），保持声明方位角` });

  // Phase 47 H（opt-in）：原片登记隔离。复用同一批已 prepared 帧，不重复解码/登记。
  // 仅在 loadFreshCorrectionContext 显式下传 opts.retakeIsolation 时启用；默认路径零影响。
  let retakeYawCheck = null;
  const isolation = opts?.retakeIsolation;
  if (isolation && Array.isArray(isolation.retakeIds)) {
    const retakeSet = new Set(isolation.retakeIds.map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean));
    const originalVoting = votingExterior.filter((p) => !retakeSet.has(typeof p?.frame?.photoId === 'string' ? p.frame.photoId.trim() : ''));
    const originalYaw = searchCommonExteriorYaw(geom, originalVoting, th);
    retakeYawCheck = compareRetakeYaw(originalYaw, commonYaw);
    if (!retakeYawCheck.ok) {
      errors.push({ code: retakeYawCheck.code, msg: retakeYawCheck.msg });
      return {
        ok: false, errors, warnings,
        stats: makeStats({
          totalFrames: safeFrames.length, uncertain: safeFrames.length, commonYawDelta: commonYaw.deltaAz,
          commonYawApplied: commonYaw.applied, commonYawReason: commonYaw.reason,
          commonYawAmbiguous: commonYaw.ambiguous, commonYawConflict: commonYaw.conflict,
          modelParts: model.parts.length, rasterizableParts: geom.rasterizableParts,
        }),
        views: safeFrames.map((f) => makeUncertainView(f, [retakeYawCheck.code])),
        retakeYawCheck,
      };
    }
  }

  // Step 3: Per-view full-resolution registration + exact owner reprojection
  const views = new Array(safeFrames.length);
  const completedByKey = new Map();
  let registered = 0, sumIoU = 0, sumInitialIoU = 0, validScored = 0;

  for (const p of prepared) {
    if (!p.valid) { views[p.index] = makeUncertainView(p.frame, p.reasons, { duplicateOf: p.duplicateOf }); continue; }
    const f = p.frame;
    const dedupKey = p.sha ? `${p.sha}|${f.kind}|${p.az}|${p.el}|${p.roll}|${p.rollLocked ? 1 : 0}|${f.w}x${f.h}` : null;
    if (dedupKey && completedByKey.has(dedupKey)) {
      const prev = completedByKey.get(dedupKey);
      if (masksEqual(f.mask, prev.sourceMask)) {
        const cloned = {
          ...prev.row, photoId: f.photoId, reasons: prev.row.reasons.slice(), pose: { ...prev.row.pose },
          transform: prev.row.transform ? { ...prev.row.transform } : null,
          owners: new Int32Array(prev.row.owners), ids: prev.row.ids.slice(),
          diagnostics: { ...prev.row.diagnostics, duplicateOf: prev.row.photoId },
        };
        views[p.index] = cloned;
        if (cloned.status === 'registered') registered += 1;
        sumIoU += cloned.iou; sumInitialIoU += cloned.initialIoU; validScored += 1;
        continue;
      }
    }

    const isExterior = f.kind === 'exterior';
    const deltaAz = isExterior && commonYaw.applied ? commonYaw.deltaAz : 0;
    const finalAz = normAz(p.az + deltaAz), finalEl = p.el;
    const raster = projectVisibleOwners(model, catalog, { az: finalAz, el: finalEl, w: f.w, h: f.h, pad: REGISTER_PAD });
    const modelSum = summarizeMask(raster.mask, f.w, f.h);

    if (!modelSum.fgCount || !raster.ids.length) {
      warnings.push({ code: 'empty-model-projection', photoId: f.photoId, msg: `视角 ${f.photoId} 在 (${finalAz}°, ${finalEl}°) 下模型投影为空，标记为 uncertain` });
      views[p.index] = makeUncertainView(f, ['empty-model-projection'], { duplicateOf: p.duplicateOf });
      continue;
    }

    const declaredModelSum = Math.abs(deltaAz) < 1e-6 ? modelSum : rasterizeSilhouette(geom, p.az, p.el, f.w, f.h, REGISTER_PAD);
    const initialIoU = computeBaselineFit(p.photoSum, declaredModelSum, p.roll, th)?.iou ?? 0;
    const aligned = isExterior
      ? refineExteriorRoll(p.photoSum, modelSum, p.roll, p.rollLocked, th, { fine: true })
      : alignTopBottomRoll(p.coarse, downsampleMask(raster.mask, f.w, f.h, COARSE_MAX_SIDE), p.photoSum, modelSum, p.roll, p.rollLocked, th);

    if (!aligned?.best) {
      views[p.index] = makeUncertainView(f, ['alignment-failed'], { initialIoU, duplicateOf: p.duplicateOf });
      continue;
    }

    const finalRoll = aligned.roll;
    const roundedTransform = { scale: roundN(aligned.best.scale, 6), dx: roundN(aligned.best.dx, 4), dy: roundN(aligned.best.dy, 4), roll: finalRoll };
    const warped = warpOwnersExact(raster.owners, raster.mask, modelSum.fgCount, p.photoSum, roundedTransform);

    // For unlocked top/bottom views, an absent roll defaults to 0 and is NOT evidence
    // of which instance sits on which side. If a competing in-plane symmetry fit swaps
    // instance ownership relative to the chosen transform, abstain as `uncertain`;
    // genuinely invariant ownership (e.g. a single symmetric part) stays registered.
    let swapsInstanceOwnership = false;
    if (!isExterior && !p.rollLocked && !aligned.ambiguity?.ambiguous && aligned.competingFits?.length) {
      let maxSwapRatio = 0;
      const swappedIdSet = new Set();
      for (const compTransform of aligned.competingFits) {
        const cmp = compareOwnersUnderTransform(warped.owners, raster.owners, f.w, f.h, compTransform, raster.ids.length);
        if (cmp.swapRatio > maxSwapRatio) maxSwapRatio = cmp.swapRatio;
        if (cmp.swapsOwnership) {
          swapsInstanceOwnership = true;
          for (const idx of cmp.swappedPartIndices) swappedIdSet.add(raster.ids[idx]);
        }
      }
      aligned.ambiguity.swapsInstanceOwnership = swapsInstanceOwnership;
      aligned.ambiguity.ownershipSwapRatio = maxSwapRatio;
      if (swapsInstanceOwnership) {
        aligned.ambiguity.ambiguous = true;
        aligned.ambiguity.swappedPartIds = raster.ids.filter((id) => swappedIdSet.has(id));
      }
    }

    const failReasons = [];
    if (aligned.ambiguity?.ambiguous) failReasons.push('ambiguous-in-plane-roll');
    if (swapsInstanceOwnership) failReasons.push('symmetry-swaps-instance-owners');
    if (warped.iou < th.minIoU) failReasons.push('poor-silhouette-fit');
    if (warped.precision < th.minPrecision) failReasons.push('low-model-precision');
    if (warped.recall < th.minRecall) failReasons.push('low-mask-recall');
    if (warped.aspectSim < th.minAspectSim) failReasons.push('aspect-ratio-mismatch');
    if (warped.clippedRatio > th.maxClippedRatio) failReasons.push('excessive-frame-clipping');
    if (roundedTransform.scale < th.minScale || roundedTransform.scale > th.maxScale) failReasons.push('implausible-scale');
    if (isExterior && commonYaw.ambiguous && failReasons.length) failReasons.push('ambiguous-common-yaw');
    if (isExterior && commonYaw.conflict && failReasons.length) failReasons.push('conflicting-exterior-yaw');

    const fitDiag = {
      iou: roundN(warped.iou, 4), initialIoU: roundN(initialIoU, 4), gain: roundN(warped.iou - initialIoU, 4),
      precision: roundN(warped.precision, 4), recall: roundN(warped.recall, 4), aspectSim: roundN(warped.aspectSim, 4),
      clippedRatio: roundN(warped.clippedRatio, 4), inFrameModelPixels: warped.inFrameModelFg, photoForegroundPixels: p.photoSum.fgCount,
    };
    const diagnostics = {
      deltas: { az: roundN(deltaAz, 2), el: 0, roll: roundN(aligned.deltaRoll, 2) },
      fit: fitDiag, ambiguity: aligned.ambiguity, rollLocked: p.rollLocked, duplicateOf: p.duplicateOf,
    };

    let row;
    if (!failReasons.length) {
      registered += 1;
      row = {
        photoId: f.photoId, sha256: f.sha256, kind: f.kind, w: f.w, h: f.h, status: 'registered', reasons: [],
        pose: { az: roundN(finalAz, 2), el: roundN(finalEl, 2), roll: finalRoll },
        iou: fitDiag.iou, initialIoU: fitDiag.initialIoU, transform: roundedTransform,
        owners: warped.owners, ids: raster.ids.slice(), diagnostics,
      };
    } else {
      warnings.push({ code: failReasons[0], photoId: f.photoId, msg: `视角 ${f.photoId} 配准未达门槛（${failReasons.join(', ')}；IoU=${fitDiag.iou}），标记为 uncertain` });
      row = makeUncertainView(f, failReasons, { iou: warped.iou, initialIoU, diagnostics });
    }

    views[p.index] = row;
    sumIoU += row.iou; sumInitialIoU += row.initialIoU; validScored += 1;
    if (dedupKey) completedByKey.set(dedupKey, { row, sourceMask: f.mask });
  }

  return {
    ok: errors.length === 0, errors, warnings,
    stats: makeStats({
      totalFrames: safeFrames.length, registered, uncertain: safeFrames.length - registered,
      exteriorFrames, independentExteriorFrames: votingExterior.length, duplicateFrames, topBottomFrames,
      commonYawDelta: commonYaw.deltaAz, commonYawApplied: commonYaw.applied, commonYawReason: commonYaw.reason,
      commonYawGain: commonYaw.gain, commonYawAmbiguous: commonYaw.ambiguous, commonYawConflict: commonYaw.conflict,
      commonYawCandidates: commonYaw.candidates, modelParts: model.parts.length, rasterizableParts: geom.rasterizableParts,
      meanIoU: validScored ? roundN(sumIoU / validScored, 4) : 0,
      meanInitialIoU: validScored ? roundN(sumInitialIoU / validScored, 4) : 0,
    }),
    views,
    ...(retakeYawCheck ? { retakeYawCheck } : {}),
  };
}
