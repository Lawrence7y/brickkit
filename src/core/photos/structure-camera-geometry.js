/**
 * Phase 46 B — pure geometry helpers for camera robustness / retake diagnosis.
 *
 * Everything here is deterministic, synchronous, read-only and allocation-bounded:
 *   · off-canvas counting mirrors `fine-part-raster.countFineOffCanvas` but also
 *     reports which side(s) of the photo the silhouette leaves through;
 *   · photo-edge statistics read the registered binary mask only;
 *   · partitioned residual analysis and boundary-support metrics are computed on
 *     the *fixed* baseline projection at the registered pose and small warp
 *     perturbations (never re-registered per candidate);
 *   · perturbation helpers reuse the production `buildWarpTransformStep`.
 *
 * No I/O, no writes, no network, no mutation of inputs.
 */

import { buildWarpTransformStep } from './register-views.js';
import { warpFineRaster } from './fine-part-raster.js';
import {
  directionAngleDeg,
  isNearDirection,
  norm360,
  viewDirection,
} from './disambiguation-view-input.js';

export const CAMERA_GEOMETRY_VERSION = '1.0';

export const round2 = (value) => {
  const r = Math.round(value * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
};

export const round4 = (value) => {
  const r = Math.round(value * 10000) / 10000;
  return Object.is(r, -0) ? 0 : r;
};

export const round6 = (value) => {
  const r = Math.round(value * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
};

/** Signed shortest angular difference a - b in degrees (wrapped to [-180, 180)). */
export function angleDiffDeg(a, b) {
  let d = norm360(a) - norm360(b);
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return Object.is(d, -0) ? 0 : d;
}

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function countMaskDifference(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return null;
  let n = 0;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) n += 1;
  return n;
}

/**
 * Forward off-canvas accounting identical to `fine-part-raster.countFineOffCanvas`
 * plus per-side raw counts and the list of touched sides.
 */
export function countOffCanvasBySide(raster, warpStep, w, h) {
  const { offX, offY, rw, rh, mask } = raster;
  const { cx, cy, cosR, sinR, scale, dx, dy } = warpStep;
  let offRaster = 0;
  let left = 0;
  let right = 0;
  let top = 0;
  let bottom = 0;
  for (let ly = 0; ly < rh; ly += 1) {
    const sy = offY + ly;
    const dmy = sy + 0.5 - cy;
    const row = ly * rw;
    const basePx = cx - sinR * dmy;
    const basePy = cy + cosR * dmy;
    for (let lx = 0; lx < rw; lx += 1) {
      const rIdx = row + lx;
      if (!mask[rIdx]) continue;
      const dmx = offX + lx + 0.5 - cx;
      const px = (basePx + cosR * dmx) * scale + dx;
      const py = (basePy + sinR * dmx) * scale + dy;
      if (px < 0 || px >= w || py < 0 || py >= h) {
        offRaster += 1;
        if (px < 0) left += 1;
        if (px >= w) right += 1;
        if (py < 0) top += 1;
        if (py >= h) bottom += 1;
      }
    }
  }
  const scale2 = scale * scale;
  const toPhoto = (n) => Math.round(n * scale2);
  const sidesRaster = { left, right, top, bottom };
  const sidesPhoto = {
    left: toPhoto(left),
    right: toPhoto(right),
    top: toPhoto(top),
    bottom: toPhoto(bottom),
  };
  const touchedSides = ['top', 'bottom', 'left', 'right'].filter((side) => sidesRaster[side] > 0);
  return {
    offRaster,
    offPhoto: toPhoto(offRaster),
    sidesRaster,
    sidesPhoto,
    touchedSides,
  };
}

/**
 * Photo-only edge statistics from the registered binary mask.
 * `borderPixels` is the unique foreground pixel count on the 1px frame border.
 */
export function photoEdgeMetrics(mask, w, h) {
  if (!(mask instanceof Uint8Array) || mask.length !== w * h) return null;
  let foreground = 0;
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  const sides = { top: 0, bottom: 0, left: 0, right: 0 };
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      if (mask[row + x] !== 1) continue;
      foreground += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (y === 0) sides.top += 1;
      if (y === h - 1) sides.bottom += 1;
      if (x === 0) sides.left += 1;
      if (x === w - 1) sides.right += 1;
    }
  }
  let borderPixels = 0;
  if (foreground > 0) {
    for (let x = 0; x < w; x += 1) {
      if (mask[x] === 1) borderPixels += 1;
      if (h > 1 && mask[(h - 1) * w + x] === 1) borderPixels += 1;
    }
    for (let y = 1; y < h - 1; y += 1) {
      if (mask[y * w] === 1) borderPixels += 1;
      if (w > 1 && mask[y * w + w - 1] === 1) borderPixels += 1;
    }
  }
  const touchedSides = ['top', 'bottom', 'left', 'right'].filter((side) => sides[side] > 0);
  return {
    foregroundPixels: foreground,
    borderPixels,
    sides,
    touchedSides,
    touchesBorder: borderPixels > 0,
    margins: foreground > 0 ? {
      left: minX,
      top: minY,
      right: w - 1 - maxX,
      bottom: h - 1 - maxY,
    } : null,
    borderShare: foreground > 0 ? round4(borderPixels / foreground) : 0,
  };
}

/** Sparse 1px 8-neighbour dilation of a binary mask (boundary pixels are few). */
export function dilateBinary(mask, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      if (!mask[row + x]) continue;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          out[ny * w + nx] = 1;
        }
      }
    }
  }
  return out;
}

/**
 * Residual + partitioned-dominance + boundary-support metrics for one warped mask
 * against the photo mask. All metrics are integer pixel counts except the rounded ratios.
 */
export function analyzeResidual(mask, photoMask, photoBoundaryDilated, w, h, rows, cols) {
  const n = w * h;
  const cells = new Array(rows * cols).fill(0);
  const boundary = new Uint8Array(n);
  const residualIndices = [];
  let residual = 0;
  let boundaryCount = 0;
  let boundaryAgree = 0;
  for (let y = 0; y < h; y += 1) {
    const ry = Math.min(rows - 1, Math.floor((y * rows) / h));
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      const idx = row + x;
      const m = mask[idx] ? 1 : 0;
      const p = photoMask[idx] ? 1 : 0;
      if (m !== p) {
        residual += 1;
        residualIndices.push(idx);
        const rx = Math.min(cols - 1, Math.floor((x * cols) / w));
        cells[ry * cols + rx] += 1;
      }
      const differs = (x > 0 && (mask[idx - 1] ? 1 : 0) !== m)
        || (x + 1 < w && (mask[idx + 1] ? 1 : 0) !== m)
        || (y > 0 && (mask[idx - w] ? 1 : 0) !== m)
        || (y + 1 < h && (mask[idx + w] ? 1 : 0) !== m);
      if (differs) {
        boundary[idx] = 1;
        boundaryCount += 1;
        if (photoBoundaryDilated[idx]) boundaryAgree += 1;
      }
    }
  }
  const baseDilated = dilateBinary(boundary, w, h);
  let residualBoundary = 0;
  for (const idx of residualIndices) {
    if (photoBoundaryDilated[idx] || baseDilated[idx]) residualBoundary += 1;
  }
  let dominantCell = 0;
  for (let i = 1; i < cells.length; i += 1) if (cells[i] > cells[dominantCell]) dominantCell = i;
  return {
    residualPixels: residual,
    cells,
    dominantCell,
    dominantShare: residual > 0 ? round4(cells[dominantCell] / residual) : 0,
    boundaryPixels: boundaryCount,
    boundaryAgreePixels: boundaryAgree,
    boundarySupportRatio: boundaryCount > 0 ? round4(boundaryAgree / boundaryCount) : 0,
    residualBoundaryPixels: residualBoundary,
    residualBoundaryShare: residual > 0 ? round4(residualBoundary / residual) : 0,
  };
}

/** Warp a raster mask through an arbitrary warp step using the production inverse map. */
export function warpMaskWithStep(raster, warpStep, w, h) {
  return warpFineRaster(raster, warpStep, w, h).mask;
}

/** Build the warp step for a similarity transform using the production function. */
export function warpStepForTransform(w, h, transform) {
  return buildWarpTransformStep(w, h, transform);
}

export function transformFromWarpStep(warpStep) {
  return {
    scale: warpStep.scale,
    dx: warpStep.dx,
    dy: warpStep.dy,
    roll: warpStep.roll,
  };
}

/** Apply one small perturbation spec to a similarity transform (pure). */
export function perturbTransform(base, spec) {
  const next = { scale: base.scale, dx: base.dx, dy: base.dy, roll: base.roll };
  if (spec.kind === 'roll') next.roll = base.roll + spec.deltaDeg;
  else if (spec.kind === 'scale') next.scale = base.scale * spec.factor;
  else if (spec.kind === 'shift') {
    if (spec.axis === 'x') next.dx = base.dx + spec.deltaPx;
    else next.dy = base.dy + spec.deltaPx;
  }
  return next;
}

export function minAngleToDirections(direction, directions) {
  if (!Array.isArray(directions) || directions.length === 0) return 180;
  let min = 180;
  for (const other of directions) {
    const d = directionAngleDeg(direction, other);
    if (d < min) min = d;
  }
  return min;
}

export {
  directionAngleDeg,
  isNearDirection,
  norm360,
  viewDirection,
};
