import { PLATE } from '../../core.js';
import { srgbToLab } from '../parts/surface-color.js';

// The sharp orthographic hull owns the calibration (including anchor, scale and
// residual roll). Project a unit cell once. Every exposed face is a translation
// of one of its three camera-facing parallelograms.
function faceBasis(grid, view) {
  const { dir } = view.cam;
  const size = [1, PLATE, 1];
  const project = (x, y, z) => grid.projectVoxelToView(x, y * PLATE, z, view, (t) => t);
  const [u, v] = project(0, 0, 0);
  const edges = size.map((s, i) => {
    const step = [0, 0, 0];
    step[i] = 1;
    const [x, y] = project(...step);
    return { x: x - u, y: y - v, depth: s * dir[i] };
  });
  const faces = [];
  for (let i = 0; i < 3; i++) {
    const a = edges[(i + 1) % 3], b = edges[(i + 2) % 3];
    const det = a.x * b.y - a.y * b.x;
    if (Math.abs(det) < 1e-7) continue;
    const normal = [0, 0, 0];
    normal[i] = Math.sign(dir[i]);
    const offset = normal[i] > 0 ? edges[i] : { x: 0, y: 0, depth: 0 };
    faces.push({ a, b, det, normal, offset });
  }
  return { project, edges, faces };
}

/** Z-buffer only the visible hull surface. No colours are sampled through the model. */
export function projectSurface(grid, cells, view, rgba, rotation) {
  const { w, h, mask } = view;
  const { project, edges, faces } = faceBasis(grid, view);
  const pixelOwner = new Int32Array(w * h).fill(-1);
  const depth = new Float64Array(w * h).fill(-Infinity);
  const unitArea = faces.reduce((sum, f) => sum + Math.abs(f.det), 0);
  for (const { x, y, z } of cells) {
    const index = grid.idx(x, y, z);
    const [u, v] = project(x, y, z);
    const d = x * edges[0].depth + y * edges[1].depth + z * edges[2].depth;
    for (const { a, b, det, normal: [nx, ny, nz], offset } of faces) {
      if (grid.get(x + nx, y + ny, z + nz)) continue;
      const x0 = u + offset.x, y0 = v + offset.y;
      const left = Math.max(0, Math.ceil(x0 + Math.min(0, a.x) + Math.min(0, b.x)));
      const right = Math.min(w - 1, Math.floor(x0 + Math.max(0, a.x) + Math.max(0, b.x)));
      const top = Math.max(0, Math.ceil(y0 + Math.min(0, a.y) + Math.min(0, b.y)));
      const bottom = Math.min(h - 1, Math.floor(y0 + Math.max(0, a.y) + Math.max(0, b.y)));
      for (let py = top; py <= bottom; py++) {
        for (let px = left; px <= right; px++) {
          const p = py * w + px;
          if (!mask[p] || !rgba[4 * p + 3]) continue;
          const s = ((px - x0) * b.y - (py - y0) * b.x) / det;
          const t = ((py - y0) * a.x - (px - x0) * a.y) / det;
          if (s < 0 || s > 1 || t < 0 || t > 1) continue;
          const distance = d + offset.depth + s * a.depth + t * b.depth;
          if (distance <= depth[p]) continue;
          depth[p] = distance;
          pixelOwner[p] = index;
        }
      }
    }
  }

  const visible = new Map();
  for (let p = 0; p < pixelOwner.length; p++) {
    const index = pixelOwner[p];
    if (index < 0) continue;
    const x = p % w, y = Math.floor(p / w);
    let hit = visible.get(index);
    if (!hit) {
      hit = { left: x, right: x, top: y, bottom: y, n: 0, r: 0, g: 0, b: 0 };
      visible.set(index, hit);
    }
    hit.left = Math.min(hit.left, x);
    hit.right = Math.max(hit.right, x);
    hit.bottom = y;
    hit.n++;
    hit.r += rgba[p * 4];
    hit.g += rgba[p * 4 + 1];
    hit.b += rgba[p * 4 + 2];
  }
  // Ignore a grazing edge or a few pixels of leakage past another surface.
  for (const [index, hit] of visible) {
    if (hit.n < Math.max(4, 0.16 * unitArea)) visible.delete(index);
    else hit.lab = srgbToLab(hit.r / hit.n, hit.g / hit.n, hit.b / hit.n);
  }
  return { photoId: view.photoId, visible, w, h, rotation, unitArea };
}

/** Invert rotatePrepared on half-open pixel edges, before normalizing xywh. */
function unrotateRect(x0, y0, x1, y1, { rotation, w, h }) {
  switch (((rotation / 90) % 4 + 4) % 4) {
    case 1: return [y0 / h, (w - x1) / w, (y1 - y0) / h, (x1 - x0) / w];
    case 2: return [(w - x1) / w, (h - y1) / h, (x1 - x0) / w, (y1 - y0) / h];
    case 3: return [(h - y1) / h, x0 / w, (y1 - y0) / h, (x1 - x0) / w];
    default: return [x0 / w, y0 / h, (x1 - x0) / w, (y1 - y0) / h];
  }
}

/** Crop only owned pixels of this component, never its invisible bounding box. */
export function visibleCrop(indices, view) {
  const { w, h, visible, unitArea, photoId } = view;
  let left = w, top = h, right = -1, bottom = -1, pixels = 0, seen = 0;
  for (const index of indices) {
    const hit = visible.get(index);
    if (!hit) continue;
    seen++;
    pixels += hit.n;
    left = Math.min(left, hit.left);
    right = Math.max(right, hit.right);
    top = Math.min(top, hit.top);
    bottom = Math.max(bottom, hit.bottom);
  }
  const coverage = seen / indices.length;
  if (coverage < 0.25 || pixels < 24) return null;
  const width = right - left + 1, height = bottom - top + 1;
  const density = pixels / (width * height);
  if (density < 0.28 || Math.min(width, height) < 3) return null;
  const pad = Math.ceil(0.55 * Math.sqrt(unitArea) + 0.08 * Math.max(width, height));
  const rectNorm = unrotateRect(Math.max(0, left - pad), Math.max(0, top - pad),
    Math.min(w, right + 1 + pad), Math.min(h, bottom + 1 + pad), view);
  if (rectNorm[2] * rectNorm[3] > 0.28 || Math.max(rectNorm[2], rectNorm[3]) > 0.8) return null;
  // Drawing only. Keep the tight footprint separate from the padded crop used
  // for task identity. Both are half-open rectangles in the original photo.
  const targetRectNorm = unrotateRect(left, top, right + 1, bottom + 1, view);
  return { photoId, rectNorm, targetRectNorm, score: coverage * Math.sqrt(density * pixels) };
}
