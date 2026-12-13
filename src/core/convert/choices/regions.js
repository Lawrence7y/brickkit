import { createHash } from 'node:crypto';
import { frameClipped, rotatePrepared } from '../../diff.js';
import { loadSharp } from '../../diff/mask-extract.js';
import { analyzeVisualHullViews, carveVisualHull, cleanMaskForHull, resolveAnchorBBox } from '../../visual-hull.js';
import { normalizePhotoDir, readPhotoBufferSafe, resolveSafePhotoPath, extractMaskWithRescue } from '../photo-io.js';
import { filterMainForegroundMask } from '../layer-profile.js';
import { classifySurfaceCells } from '../parts/surface-classifier.js';
import { projectSurface, visibleCrop } from './projection.js';

const compareId = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const directionSteps = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]];
const interval = (lo, hi) => lo === hi ? lo : [lo, hi];

async function prepareViews(photos, dir, warnings) {
  const candidates = [];
  const hashes = new Set();
  for (const photo of photos) {
    const photoId = photo.id;
    const skip = (code, msg) => warnings.push({ code, msg, photoId });
    if (photo.degraded) {
      skip('degraded-mask', '已跳过标记为降级的照片');
      continue;
    }
    const { azimuth: az, elevation: el, roll = 0 } = photo;
    if (![az, el, roll].every(Number.isFinite) || Math.abs(el) > 90 || az < 0 || az > 360) {
      skip('choice-pose-invalid', '缺少有效的方位角、俯仰角或滚转角');
      continue;
    }
    const read = readPhotoBufferSafe(dir, photo.file);
    if (!read.ok) {
      skip(read.code, read.warning?.msg ?? '无法读取照片');
      continue;
    }
    // The external mask loader verifies both hashes, but its own paths are not
    // confined to photoDir. Check the same trimmed file name before calling it.
    if (photo.foregroundMask != null) {
      const file = photo.foregroundMask.file;
      const safe = resolveSafePhotoPath(dir, typeof file === 'string' ? file.trim() : file);
      if (!safe.ok) return { code: safe.code, error: safe.warning.msg };
    }
    const hash = createHash('sha256').update(read.buf).digest('hex');
    if (hashes.has(hash)) {
      skip('choice-duplicate-photo', '重复的照片不能提供独立的投影视角');
      continue;
    }
    // Cap the work image *before* extraction, which otherwise resizes by height
    // alone. Preserve the usual 320px mask height on ordinary camera images.
    let meta;
    try {
      const sharp = await loadSharp();
      meta = await sharp(read.buf).metadata();
    } catch (err) {
      skip('photo-decode-failed', `照片解码失败，已跳过。${err.message}`);
      continue;
    }
    const height = Math.min(320, Math.floor(640 * meta.height / meta.width));
    if (!(height >= 16 && height * meta.width / meta.height >= 16)) {
      skip('choice-mask-invalid', '画幅过窄，无法定位局部');
      continue;
    }
    const masked = await extractMaskWithRescue(read.buf, {
      dir: dir.dir, height, subject: photo.subject, foregroundMask: photo.foregroundMask,
      elevation: el, whiteRescue: Boolean(photo.whiteRescue), autoRescue: photo.whiteRescue === undefined,
      symmetricRescue: Boolean(photo.symmetricRescue ?? photo.whiteRescue),
    });
    if (!masked.ok) {
      skip(masked.code, masked.warning.msg);
      continue;
    }
    if (masked.info.degraded) {
      skip('degraded-mask', '掩膜降级，已跳过');
      continue;
    }
    // Same split as vh-diagnose. The fractional rotation lives in the camera.
    const rotation = Math.round(roll / 90) * 90;
    const oriented = rotatePrepared(masked.info, rotation);
    const { w, h, rgba } = oriented;
    const main = filterMainForegroundMask(oriented.mask, w, h);
    if (frameClipped({ mask: main, w, h })) {
      skip('degraded-mask', '主体被裁切，已跳过');
      continue;
    }
    const { mask } = cleanMaskForHull(main, w, h);
    const bbox = resolveAnchorBBox(mask, w, h);
    if (!bbox || bbox.maxX - bbox.minX < 8 || bbox.maxY - bbox.minY < 8) {
      skip('choice-mask-invalid', '掩膜缺少可定位的主体');
      continue;
    }
    hashes.add(hash);
    candidates.push({ photo, maskInfo: { mask, maskConfidence: oriented.maskConfidence }, rotation, rgba,
      hull: { photoId, az, el, camRoll: rotation - roll, w, h, mask, bbox } });
  }
  const analysis = analyzeVisualHullViews(candidates);
  for (const { photoId, reason } of analysis.droppedViews) {
    warnings.push({ code: reason, photoId, msg: '已跳过重复或不可用的视角' });
  }
  if (!analysis.canCarve) {
    return { code: analysis.reason, error: '需要至少两个有完整机位、掩膜有效且视线不共线的独立视角' };
  }
  return { views: analysis.usableViews };
}

// Colours are compared only within a single image, so an exposure change across
// views cannot create a seam. Anchor the flood to its seed to limit colour drift.
function similar([l, a, b], [l2, a2, b2]) {
  return ((l - l2) * 0.7) ** 2 + (a - a2) ** 2 + (b - b2) ** 2 < 18 ** 2;
}

function* components(grid, surfaces, view, visibility) {
  const visited = new Set();
  for (const [start, hit] of view.visible) {
    if (visited.has(start)) continue;
    const seed = surfaces.get(start);
    const indices = [start];
    visited.add(start);
    let contrast = 0;
    for (const i of indices) {
      const c = surfaces.get(i);
      let edge = false;
      for (const [dx, dy, dz] of directionSteps) {
        const x = c.x + dx, y = c.y + dy, z = c.z + dz;
        if (!grid.inBounds(x, y, z)) continue;
        const j = grid.idx(x, y, z);
        const neighbor = view.visible.get(j);
        if (!neighbor) continue;
        if (!similar(hit.lab, neighbor.lab)) {
          edge = true;
          continue;
        }
        if (visited.has(j) || (visibility && visibility[j] !== visibility[start])) continue;
        const other = surfaces.get(j);
        if (seed.kind !== other.kind || seed.rot !== other.rot) continue;
        visited.add(j);
        indices.push(j);
      }
      if (edge) contrast++;
    }
    if (indices.length >= 2) yield { indices, contrast: contrast / indices.length };
  }
}

function suggest({ kind, ridge }, dx, dy, dz) {
  if (ridge) return ['slope', 'cslope', 'box', 'step'];
  switch (kind) {
    case 'round': return ['round', 'box', 'plate'];
    // A single exposed row abutting a taller wall is also consistent with
    // a level ledge. Prefer a slope only with support over multiple heights.
    case 'slope': return dy > 1 ? ['slope', 'step', 'cslope', 'box'] : ['plate', 'step', 'box', 'slope'];
    case 'step': return ['step', 'slope', 'plate', 'box'];
    case 'arch': return ['arch', 'plate', 'box'];
    case 'plate': return ['plate', 'tile', 'box'];
    default:
      if (dy === 1) return ['plate', 'tile', 'box'];
      if (Math.max(dx, dz) <= 2 && dy >= 3) return ['box', 'round', 'plate'];
      return ['box', 'plate', 'tile'];
  }
}

// vh-diagnose fits several silhouettes. Check whether the same local cells
// are still exposed on its alternate grids. Never expand a region to get a
// match. Only the primary orthographic grid supplies pixels and camera poses.
function detectionGrids(masks, dims) {
  const level = masks.filter((v) => Math.abs(v.el) < 10);
  const obliqueOnly = level.length > 0 && level.every((v) => Math.abs(v.az - 90 * Math.round(v.az / 90)) > 10);
  const carve = (opts) => carveVisualHull(masks, dims, { align: 'auto', ...opts });
  const sharp = { carveFidelity: 'sharp' };
  const grid = carve(obliqueOnly ? sharp : { ...sharp, topExact: true, sampleY: 0.65 });
  const alternatives = [{}, obliqueOnly
    ? { ...sharp, perspective: 1.2, perspectiveScale: 0.8, sampleVotes: 6 }
    : { ...sharp, topExact: true, margin: 1 }];
  const support = alternatives.map((options) => {
    const probe = carve(options);
    const exposed = new Uint8Array(grid.data.length);
    for (const { x, y, z } of classifySurfaceCells(probe).cells) exposed[grid.idx(x, y, z)] = 1;
    return exposed;
  });
  return { grid, support };
}

function describe({ indices, contrast }, surfaces, views, grid, support) {
  let x0 = grid.xStuds, y0 = grid.yPlates, z0 = grid.zStuds, x1 = 0, y1 = 0, z1 = 0;
  for (const i of indices) {
    const { x, y, z } = surfaces.get(i);
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    z0 = Math.min(z0, z); z1 = Math.max(z1, z);
  }
  const dx = x1 - x0 + 1, dy = y1 - y0 + 1, dz = z1 - z0 + 1;
  const volume = dx * dy * dz;
  // Skip broad walls, entire courses and sparse, bent patches whose bounding
  // box would apply the answer to too many unrelated cells.
  if (dx === grid.xStuds && dz === grid.zStuds) return null;
  if (dx > 6 || dz > 6 || dy > 15 || volume > 0.14 * grid.data.length || indices.length < volume * 0.55) return null;
  const crops = views.map((view) => visibleCrop(indices, view)).filter(Boolean)
    .sort((a, b) => b.score - a.score || compareId(a.photoId, b.photoId)).slice(0, 3);
  if (!crops.length) return null;
  const kind = surfaces.get(indices[0]).kind;
  const ridge = indices.some((i) => surfaces.get(i).ridge);
  const suggestedKinds = suggest({ kind, ridge }, dx, dy, dz);
  const region = { x: interval(x0, x1), y: interval(y0, y1), z: interval(z0, z1) };
  // Prefer resolved colour boundaries over a long uniform edge. Saturate the
  // support terms so the largest wall cannot monopolize the questions.
  const agreement = support.reduce((sum, exposed) => {
    const hits = indices.reduce((n, i) => n + exposed[i], 0);
    return sum + (hits ? 0.5 + 0.5 * hits / indices.length : 0);
  }, 0) / support.length;
  const score = Math.min(1, indices.length / 5) + Math.min(1, crops[0].score / 48)
    + (crops.length - 1) * 0.75 + (kind === 'box' && !ridge ? 0 : 0.6)
    + 0.5 * indices.length / volume + 0.6 * contrast + 1.4 * agreement;
  const task = { region, views: crops.map(({ photoId, rectNorm, targetRectNorm }) => ({ photoId, rectNorm, targetRectNorm })), suggestedKinds };
  return { task, score, x0, x1, y0, y1, z0, z1, volume };
}

function overlaps(a, b) {
  const length = (lo, hi) => Math.max(0, Math.min(a[hi], b[hi]) - Math.max(a[lo], b[lo]) + 1);
  const intersection = length('x0', 'x1') * length('y0', 'y1') * length('z0', 'z1');
  return intersection >= 0.4 * Math.min(a.volume, b.volume);
}

function selectRegions(grid, views, { cells, ridges }, support, maxTasks) {
  const surfaces = new Map(cells.map((c) => [grid.idx(c.x, c.y, c.z), c]));
  for (const { x, y, z, width, axis } of ridges) {
    for (let i = 0; i < width; i++) {
      const index = grid.idx(x + (axis === 'z' ? i : 0), y, z + (axis === 'x' ? i : 0));
      if (surfaces.has(index)) surfaces.get(index).ridge = true;
    }
  }
  const visibility = new Uint32Array(grid.data.length);
  for (const [i, view] of views.entries()) {
    for (const j of view.visible.keys()) visibility[j] |= 1 << i;
  }
  // The second pass separates features at occlusion boundaries, e.g. a roof
  // end visible in profile and from above, independent of a flat middle run.
  const candidates = [];
  for (const view of views) {
    for (const split of [null, visibility]) {
      for (const component of components(grid, surfaces, view, split)) {
        const item = describe(component, surfaces, views, grid, support);
        if (item) candidates.push(item);
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.y0 - b.y0 || a.z0 - b.z0 || a.x0 - b.x0);
  const selected = [];
  const counts = new Map();
  const seenViews = new Set();
  while (selected.length < maxTasks) {
    let best = null, bestScore = -Infinity;
    for (const c of candidates) {
      const newAngles = c.task.views.filter((v) => !seenViews.has(v.photoId)).length;
      const score = c.score + 0.5 * newAngles - 0.7 * (counts.get(c.task.suggestedKinds[0]) ?? 0);
      if (score <= bestScore || selected.some((s) => overlaps(c, s))) continue;
      best = c;
      bestScore = score;
    }
    if (!best) break;
    selected.push(best);
    for (const view of best.task.views) seenViews.add(view.photoId);
    const kind = best.task.suggestedKinds[0];
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return selected.map((item) => item.task);
}

/** Discover local surface choices in the same stud / plate frame used by the fitter. */
export async function detectChoiceRegions({ photoSet, photoDir, dims, maxTasks = 6 } = {}) {
  const warnings = [];
  const fail = (code, error) => ({ ok: false, code, error, warnings });
  const axes = [dims?.xStuds, dims?.yPlates, dims?.zStuds];
  if (!axes.every((v) => Number.isSafeInteger(v) && v >= 2)) {
    return fail('choice-dims-invalid', '请提供明确的宽、深格数与高度片数，每轴为不小于 2 的整数');
  }
  const volume = dims.xStuds * dims.yPlates * dims.zStuds;
  if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > 12) {
    return fail('choice-max-tasks-invalid', 'maxTasks 必须是 1 到 12 的整数');
  }
  if (!Array.isArray(photoSet?.photos)) return fail('choice-photos-invalid', '需要照片清单 photos');
  const photos = photoSet.photos.filter((p) => ['exterior', 'top', 'bottom', 'manual'].includes(p?.kind)
    && (!p.state || p.state === 'closed'));
  if (photos.some((p) => typeof p.id !== 'string' || !p.id.trim()) || new Set(photos.map((p) => p.id)).size !== photos.length) {
    return fail('choice-photo-id-invalid', '每张照片必须有唯一且非空的 id');
  }
  // One bit per camera in the visibility signature. Bound allocation and
  // the seven projection samples tested per voxel/view pair before carving.
  if (photos.length > 32 || volume > 131072 || volume * photos.length > 1048576 || Math.max(...axes) > 256) {
    return fail('choice-budget-exceeded', '照片数量或体素网格过大，请缩小规模后重试');
  }
  const dir = normalizePhotoDir(photoDir);
  if (!dir.ok) return fail(dir.code, dir.warning.msg);
  try {
    const input = await prepareViews(photos.sort((a, b) => compareId(a.id, b.id)), dir, warnings);
    if (input.error) return fail(input.code, input.error);
    // Omit colour voting in the hull: only pixels winning the depth test below
    // may contribute colour, with no propagation to the inside of the model.
    const { grid, support } = detectionGrids(input.views.map((v) => v.hull), dims);
    const surface = classifySurfaceCells(grid, { roundColumns: true });
    const views = grid.colorViews.map((view, i) =>
      projectSurface(grid, surface.cells, view, input.views[i].rgba, input.views[i].rotation));
    const regions = selectRegions(grid, views, surface, support, maxTasks);
    if (!regions.length) return fail('choice-no-regions', '未找到有可靠可见像素的紧凑表面区域');
    return { ok: true, regions, warnings };
  } catch (err) {
    return fail(err.name === 'ExternalPhotoMaskError' ? err.code : 'choice-detection-failed', err.message);
  }
}
