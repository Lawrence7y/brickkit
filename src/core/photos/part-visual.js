/** Conservative per-part photo diagnostics over T4's unique visible-owner pixels. */
import { hexToRgb } from '../cpu-raster.js';
import * as visibility from '../repair/visibility.js';

export const PART_VISUAL_FORMAT = 'brickkit-part-visual';
export const PART_VISUAL_VERSION = '2.0';

const DEFAULT_PAD = 0.08;

function bboxOf(mask, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) {
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  }
  return x1 < x0 ? null : { x0, y0, x1, y1 };
}

/** Forward screen rotation F(θ) used by `cpu-raster`'s declared roll. */
function forwardRotate(x, y, cx, cy, radians) {
  const c = Math.cos(radians), s = Math.sin(radians), dx = x - cx, dy = y - cy;
  return [cx + c * dx - s * dy, cy + s * dx + c * dy];
}

/** Inverse screen rotation G(θ) = F(-θ): maps a photo pixel back to the model raster. */
function inverseRotate(x, y, cx, cy, radians) {
  const c = Math.cos(radians), s = Math.sin(radians), dx = x - cx, dy = y - cy;
  return [cx + c * dx + s * dy, cy - s * dx + c * dy];
}

/**
 * Exact bounding box of the whole model silhouette after the declared roll is
 * applied. The projection centers the model at the image center, so the pivot is
 * the image center — rotating it around the silhouette bbox center would shift
 * the picture and make the single global fit wrong. Pixel squares are rotated by
 * their four corners (not just their centers) so no half-pixel is lost.
 */
function rotatedSilhouetteBox(mask, w, h, rollRad) {
  const cx = w / 2, cy = h / 2;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!mask[y * w + x]) continue;
    for (let i = 0; i < 4; i++) {
      const [px, py] = forwardRotate(x + (i & 1), y + ((i >> 1) & 1), cx, cy, rollRad);
      if (px < x0) x0 = px;
      if (px > x1) x1 = px;
      if (py < y0) y0 = py;
      if (py > y1) y1 = py;
    }
  }
  return x1 < x0 ? null : { x0, y0, x1, y1 };
}

function maskProvenanceOf(maskEvidence) {
  if (!maskEvidence || typeof maskEvidence !== 'object') return { source: 'unspecified', verification: 'unspecified', valid: null, reviewed: null, degraded: null };
  const source = maskEvidence.source ?? 'unspecified';
  return {
    source,
    verification: maskEvidence.verification ?? 'unspecified',
    valid: maskEvidence.valid ?? null,
    reviewed: maskEvidence.reviewed ?? null,
    degraded: maskEvidence.degraded ?? null,
    declaredFile: maskEvidence.declared?.file ?? null,
    declaredMethod: maskEvidence.declared?.method ?? null,
  };
}

function emptyReport(camera, reason, parts = [], maskEvidence = null) {
  const statuses = parts.map((p) => ({ id: p.id, part: p.part, status: 'unknown', color: 'unknown', geometry: 'unknown', confidence: null, riskFlags: [], unknown: [reason] }));
  return {
    format: PART_VISUAL_FORMAT, version: PART_VISUAL_VERSION, status: 'unknown', reason, camera, alignment: null,
    maskProvenance: maskProvenanceOf(maskEvidence),
    coverage: { totalParts: parts.length, judgeable: 0, judgeableRatio: 0 },
    counts: { parts: parts.length, mismatch: 0, consistent: 0, unknown: parts.length },
    unknownReasons: { [reason]: parts.length }, parts: statuses,
    limitations: ['未产生可归因的逐件证据，因此不宣称任何零件一致。'],
  };
}

/**
 * Evaluate one declared photo view. The only part attribution source is the
 * unique-pixel owner index produced by T4 (`projectVisibleOwners`); ties (-2)
 * are deliberately excluded and never guessed.
 *
 * Pose is unified: the owner raster, the optional T4 per-part tie statistic and
 * the photo grid all use the same `{az, el, w, h, pad}`. Exactly one global
 * similarity transform (scale + translation) plus the photo manifest's declared
 * `roll` aligns the whole silhouette; no part ever gets its own camera fit.
 */
export function evaluatePartVisual(model, catalog, { rgba, photoMask, w, h, camera = {}, visibility: suppliedVisibility = null, maskEvidence = null } = {}, opts = {}) {
  if (!model || !Array.isArray(model.parts) || !model.parts.length) throw new TypeError('model.parts must be non-empty');
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 16 || h < 16 || rgba?.length < w * h * 4 || photoMask?.length < w * h) throw new TypeError('photo buffers must be valid RGBA and mask arrays');
  const az = camera.azimuth ?? camera.az ?? 0, el = camera.elevation ?? camera.el ?? 0, roll = camera.roll ?? 0;
  const cam = { azimuth: az, elevation: el, roll };
  const view = { az, el };
  const pad = opts.pad ?? DEFAULT_PAD;
  const ownersFn = visibility.projectVisibleOwners;
  if (typeof ownersFn !== 'function') return emptyReport(cam, 'visible-owner-raster-unavailable', model.parts, maskEvidence);

  const photoBox = bboxOf(photoMask, w, h);
  const raster = ownersFn(model, catalog, { az, el, w, h, pad });
  const modelBox = bboxOf(raster.mask, w, h);
  if (!photoBox || !modelBox || !raster.ids.length) return emptyReport(cam, 'empty-photo-or-owner-raster', model.parts, maskEvidence);

  // A single global fit: the declared roll is applied once to the whole model
  // silhouette, then scale + translation are fitted from that silhouette alone.
  const rollRad = roll * Math.PI / 180;
  const pivotX = w / 2, pivotY = h / 2;
  const rb = rotatedSilhouetteBox(raster.mask, w, h, rollRad);
  if (!rb) return emptyReport(cam, 'empty-model-silhouette-after-roll', model.parts, maskEvidence);
  const rw = Math.max(1e-6, rb.x1 - rb.x0), rh = Math.max(1e-6, rb.y1 - rb.y0);
  const fw = photoBox.x1 - photoBox.x0 + 1, fh = photoBox.y1 - photoBox.y0 + 1;
  const scale = Math.min(fw / rw, fh / rh);
  const dx = photoBox.x0 + (fw - rw * scale) / 2 - rb.x0 * scale;
  const dy = photoBox.y0 + (fh - rh * scale) / 2 - rb.y0 * scale;

  const indexById = new Map();
  for (let i = 0; i < model.parts.length; i++) indexById.set(model.parts[i].id ?? `part_${i}`, i);
  const nParts = model.parts.length;
  const accum = Array.from({ length: nParts }, () => ({ ownerPixels: 0, photoForegroundPixels: 0, r: 0, g: 0, b: 0 }));
  let intersection = 0, union = 0, tiePhotoPixels = 0;
  for (let y = photoBox.y0; y <= photoBox.y1; y++) for (let x = photoBox.x0; x <= photoBox.x1; x++) {
    // Undo the global scale/translation, then undo the declared roll. This is the
    // only inverse camera transform in the implementation.
    const rx = (x + 0.5 - dx) / scale, ry = (y + 0.5 - dy) / scale;
    const [sxF, syF] = inverseRotate(rx, ry, pivotX, pivotY, rollRad);
    const sx = Math.floor(sxF), sy = Math.floor(syF);
    const owner = sx >= 0 && sx < w && sy >= 0 && sy < h ? raster.owners[sy * w + sx] : -1;
    const projected = owner !== -1;
    const photoFg = photoMask[y * w + x] === 1;
    if (projected && photoFg) intersection++;
    if (projected || photoFg) union++;
    if (owner === -2) { tiePhotoPixels++; continue; }
    if (owner < 0 || owner >= raster.ids.length) continue;
    const pi = indexById.get(raster.ids[owner]);
    if (pi === undefined) continue;
    const a = accum[pi];
    a.ownerPixels++;
    if (photoFg) {
      a.photoForegroundPixels++;
      a.r += rgba[(y * w + x) * 4]; a.g += rgba[(y * w + x) * 4 + 1]; a.b += rgba[(y * w + x) * 4 + 2];
    }
  }
  const globalIoU = union ? intersection / union : 0;

  // Per-part tie counts come from T4's same-rasterizer visibility pass with the
  // identical pose. They are reasons (ambiguity), never pixel evidence.
  const vis = suppliedVisibility ?? visibility.detectVisibleParts(model, catalog, { views: [view], resolution: { w, h }, pad });

  const colorDefs = catalog?.colors ?? {};
  const minVisible = opts.minVisiblePixels ?? 4;
  const minPhoto = opts.minPhotoPixels ?? 8;
  const colorThreshold = opts.colorDistanceThreshold ?? 72;
  const geomThreshold = opts.geometryCoverageThreshold ?? 0.55;
  const iouThreshold = opts.minGlobalSilhouetteIoU ?? 0.55;

  const globalOk = globalIoU >= iouThreshold;
  const maskInvalid = maskEvidence?.valid === false;
  const maskDegraded = maskEvidence?.degraded === true;
  const maskUnverified = maskEvidence?.source === 'external-mask-png' && maskEvidence?.verification !== 'dual-sha256-verified';
  const poseReliable = globalOk && !maskInvalid && !maskDegraded && !maskUnverified;

  const parts = [];
  const unknownReasons = {};
  for (let index = 0; index < model.parts.length; index++) {
    const p = model.parts[index], id = p.id ?? `part_${index}`, a = accum[index];
    const v = vis?.perPart?.[id];
    const tiePixels = v?.views?.find((x) => x.az === az && x.el === el)?.tiePixels ?? v?.tiePixels ?? 0;
    const reasons = [];
    if (!a.ownerPixels) reasons.push('insufficient-unique-owner-pixels');
    if (tiePixels > 0) reasons.push('ambiguous-depth-ties');
    if (!globalOk) reasons.push('camera-or-global-alignment-mismatch');
    if (maskInvalid) reasons.push('foreground-mask-invalid');
    if (maskDegraded) reasons.push('foreground-mask-unreviewed-or-degraded');
    if (maskUnverified) reasons.push('foreground-mask-verification-failed');

    const observed = a.photoForegroundPixels ? [a.r / a.photoForegroundPixels, a.g / a.photoForegroundPixels, a.b / a.photoForegroundPixels] : null;
    const expected = colorDefs[String(p.color ?? 71)]?.hex ? hexToRgb(colorDefs[String(p.color ?? 71)].hex) : null;
    const colorDistance = observed && expected ? Math.hypot(observed[0] - expected[0], observed[1] - expected[1], observed[2] - expected[2]) : null;
    if (!expected) reasons.push('catalog-color-unavailable');
    if (a.photoForegroundPixels < minPhoto) reasons.push('insufficient-photo-owner-pixels');

    // Geometry and colour are judged separately. Geometry only needs owned model
    // pixels plus a trustworthy global pose: a part whose owned pixels sit on
    // photo *background* is absent/moved, which is real positional evidence.
    // Colour still needs enough photo foreground pixels inside that owned area.
    const partPoseOk = poseReliable && tiePixels === 0 && a.ownerPixels >= minVisible;
    const coverage = a.ownerPixels ? a.photoForegroundPixels / a.ownerPixels : null;
    let geometry = 'unknown';
    if (partPoseOk && coverage !== null) geometry = coverage < geomThreshold ? 'mismatch' : 'consistent';
    let color = 'unknown';
    if (partPoseOk && expected && a.photoForegroundPixels >= minPhoto && colorDistance !== null) color = colorDistance > colorThreshold ? 'mismatch' : 'consistent';

    let status = 'unknown';
    if (partPoseOk) {
      if (color === 'mismatch' || geometry === 'mismatch') status = 'mismatch';
      else if (color === 'consistent' && geometry === 'consistent') status = 'consistent';
    }

    // Diagnostic-only risk flags: they never change a judgement. They expose why
    // a mismatch may be a false positive (thin pixel support, coarse mask edges,
    // or a colour distance barely over the threshold).
    const riskFlags = [];
    if (status === 'mismatch') {
      if (color === 'mismatch' && colorDistance !== null && colorDistance <= colorThreshold * 1.25) riskFlags.push('color-near-threshold');
      if (a.ownerPixels < Math.max(16, minVisible * 4)) riskFlags.push('low-owner-pixel-support');
      if (geometry === 'mismatch' && coverage !== null && coverage > 0 && coverage < geomThreshold) riskFlags.push('partial-coverage-geometry');
    }
    const confidence = status === 'unknown' ? null : riskFlags.length ? 'low' : 'normal';

    if (status === 'unknown') for (const r of reasons) unknownReasons[r] = (unknownReasons[r] ?? 0) + 1;

    parts.push({
      id, part: p.part, status, color, geometry, confidence, riskFlags,
      colorDistance: colorDistance === null ? null : +colorDistance.toFixed(2),
      visiblePixels: a.ownerPixels,
      coverage: coverage === null ? null : +coverage.toFixed(4),
      tiePixels,
      staticVisibility: v?.status ?? null,
      footprintPixels: v?.footprintPixels ?? null,
      evidence: { uniqueOwnerPixels: a.ownerPixels, tiePixels, photoForegroundPixels: a.photoForegroundPixels, observedRgb: observed?.map((x) => +x.toFixed(1)) ?? null, expectedRgb: expected },
      unknown: reasons,
    });
  }

  const counts = { parts: parts.length, mismatch: parts.filter((p) => p.status === 'mismatch').length, consistent: parts.filter((p) => p.status === 'consistent').length, unknown: parts.filter((p) => p.status === 'unknown').length };
  const judgeable = counts.mismatch + counts.consistent;
  let photoForeground = 0; for (const bit of photoMask) if (bit) photoForeground++;
  return {
    format: PART_VISUAL_FORMAT, version: PART_VISUAL_VERSION,
    status: counts.unknown === counts.parts ? 'unknown' : 'evaluated', camera: cam,
    pose: { az, el, roll, resolution: [w, h], pad },
    alignment: {
      method: 'one-global-scale-translation-with-declared-roll',
      silhouetteIoU: +globalIoU.toFixed(4), scale: +scale.toFixed(5), translation: [+dx.toFixed(2), +dy.toFixed(2)],
      rollApplied: roll, photoForeground, photoBBox: photoBox, modelBBox: modelBox, tiePhotoPixels,
      gate: { minGlobalSilhouetteIoU: iouThreshold, passed: globalOk },
    },
    maskProvenance: maskProvenanceOf(maskEvidence),
    ownerSource: 'T4 projectVisibleOwners; unique owner pixels only; ties (-2) excluded',
    coverage: { totalParts: nParts, judgeable, judgeableRatio: nParts ? +(judgeable / nParts).toFixed(4) : 0 },
    counts, unknownReasons, parts,
    limitations: [
      '归因仅使用模型当前姿态下的唯一可见 owner 像素；owner 像素表示模型归属，不是从照片识别出的零件身份。',
      '区域前景覆盖、目录 RGB 与全局对齐只能提供诊断线索；透视、反光、阴影、掩膜粗边、照片外遮挡与并列遮挡都可能使结论 unknown 或产生残余误报。',
      '照片前景里若存在未建模的外部遮挡物，被遮挡件的覆盖不会下降，而颜色会被污染，可能误报为颜色不一致。',
    ],
  };
}
