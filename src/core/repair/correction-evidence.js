/**
 * @fileoverview Phase 36 Task B: Geometric multi-view photo-residual comparison for
 * single-instance correction trials under immutable Phase 35 baseline cameras.
 *
 * Pure synchronous CPU algorithm: zero I/O, zero timestamps, zero randomness, zero
 * input mutation, bounded work, and no dense buffers in returned reports.
 *
 * ── Core principles ──────────────────────────────────────────────────────────
 * 1. Fixed baseline camera & orthographic framing:
 *    Each registered view's orthographic camera (`center`, `hw`, `hh`, `dir`,
 *    `depthEps`) is computed ONCE from the original baseline `model` via
 *    `createBaselineProjectionFrame`, and warped with the exact Phase 35 2D
 *    similarity transform (`scale`, `dx`, `dy`, `roll`) via `buildWarpTransformStep`.
 *    No refit, no recenter, no rescale, no new camera search per trial. Bystander
 *    pixels stay bit-for-bit fixed even when a candidate changes the model's 3D
 *    bounding box.
 * 2. Baseline provenance & reproduction verification:
 *    Before crediting any view, baseline reprojection must match `registration.ids`
 *    and reproduce `registration.owners` (including `-2` depth ties and angled
 *    poses) bit-for-bit, with frame/registration `photoId`, `sha256`, `kind`,
 *    dimensions, pose, roll-lock, and transform provenance verified.
 * 3. Full-frame silhouette accounting & off-canvas guard:
 *    Candidate models rasterize onto an integer-offset expanded grid when needed
 *    (keeping `[0,w)×[0,h)` sampling bit-for-bit identical) and forward-map
 *    silhouette pixels into photo space. Candidate pixels projected off the photo
 *    canvas (or exceeding raster bounds) are accounted for in `afterError` and
 *    `lostPixels` and trigger conservative clipping veto so hiding parts off-screen
 *    can never appear as an improvement.
 * 4. Unique attribution & anti-hiding:
 *    Improvements (`gainedPixels`) are credited ONLY on silhouette-changed pixels
 *    uniquely attributable to `trial.partId` (never `-2` ties or bystanders), and a
 *    view can vote `'support'` only when the candidate part remains uniquely visible
 *    inside photo foreground (`candUniqueFgPixels >= minCandidateVisiblePixels`).
 *    All global regressions (`lostPixels`) are kept unconditionally.
 * 5. Uncertainty quantification & multi-view independence:
 *    Changed pixels lying simultaneously on the 1-px `photoMask` boundary AND the
 *    1-px `baseMask` boundary form the discrete boundary-uncertainty band
 *    (`uncertaintyPixels`). Support requires net gain strictly beyond both the
 *    noise floor and boundary uncertainty, plus gain purity `>= 0.65`. Views are
 *    deduplicated by `sha256` and unit-sphere direction separation (`<= 20°`,
 *    handling az wrap, polar collapse, and roll-only changes while keeping opposite
 *    views like az 0 vs 180 independent). Regressions inside any group or any view
 *    are NEVER dropped and veto improvement.
 * 6. Pure geometry only:
 *    Never recolors, never reads `frame.rgba`, never uses sample color to rank, and
 *    never infers part identity (`identityAccepted: false`).
 */

import { partBoxes } from '../core.js';
import {
  REGISTER_PAD,
  REGISTRATION_THRESHOLDS,
  buildWarpTransformStep,
} from '../photos/register-views.js';
import {
  LIMITS as VISIBILITY_LIMITS,
  createBaselineProjectionFrame,
  projectVisibleOwnersWithFrame,
} from './visibility.js';

export const CORRECTION_EVIDENCE_FORMAT = 'brickkit-correction-evidence/1';
export const CORRECTION_EVIDENCE_VERSION = '1.0';

/**
 * Documented geometric decision thresholds (purely discrete raster/camera geometry,
 * not tuned to any private sample).
 */
export const CORRECTION_EVIDENCE_THRESHOLDS = Object.freeze({
  /** Minimum independent registered views supporting geometric gain for 'improved'. */
  minIndependentSupportViews: 2,
  /** Unit-sphere angular threshold (deg): directions within <= 20° collapse (matches Phase 35 fuse-locations). */
  viewSameDirectionDeg: 20,
  /** Minimum net silhouette error reduction (pixels) in a single view for 'support'. */
  minSupportNetPixels: 8,
  /** Minimum net silhouette error reduction relative to photo foreground area (0.1%). */
  minSupportFgRatio: 0.001,
  /** Minimum purity ratio `gainedPixels / changedPixels` for a view to count as 'support'. */
  minSupportGainRatio: 0.65,
  /** Net gain must strictly exceed `supportBoundaryUncertaintyFactor * uncertaintyPixels`. */
  supportBoundaryUncertaintyFactor: 1.0,
  /** Candidate part must retain >= 4 unique foreground pixels in a supporting view (anti-hiding). */
  minCandidateVisiblePixels: 4,
  /** Conservative net error increase (pixels) triggering a single-view 'regression'. */
  minRegressNetPixels: 6,
  /** Conservative net error increase relative to photo foreground area (0.08%). */
  minRegressFgRatio: 0.0008,
  /** Conservative boundary factor so real regressions are never masked by edge jitter. */
  regressBoundaryUncertaintyFactor: 0.5,
  /** Maximum off-canvas clipped ratio allowed when candidate increases clipping (matches Phase 35). */
  maxClippedRatio: REGISTRATION_THRESHOLDS.maxClippedRatio,
  /** Bounded input limits. */
  maxContexts: 64,
  maxTrials: 128,
});

export const CORRECTION_EVIDENCE_LIMITATIONS = Object.freeze([
  '固定正交相机残差：所有候选均在基准模型的正交取景框与 Phase 35 配准变换下对比，不重新搜索机位，也不建模透视畸变。',
  '纯几何轮廓对比：仅比较二值轮廓掩膜与唯一零件归属，完全不读取照片颜色、不改色、不用颜色排序。',
  '保守弃权与反隐藏：候选裁切越界、隐藏入内部或仅剩 -2 并列深度时拒绝判定改进；任一视角出现显著回退即一票否决。',
  '独立视角去重：按 sha256 与单位球面视向夹角（≤20°，含 0/360 环绕、极点塌缩与纯滚转）归并独立组，防止重复帧刷票且不丢弃回退。',
  '非身份确认：verdict=improved 仅代表多视角几何轮廓残差下降，不构成零件身份确认（identityAccepted 恒为 false）。',
]);

const HEX64_LOWER = /^[0-9a-f]{64}$/;
const ALLOWED_KINDS = new Set(['exterior', 'top', 'bottom']);
const ALLOWED_TRIAL_KINDS = new Set(['move', 'rotate', 'replace', 'combined']);
export const VALID_ROTS = new Set([0, 90, 180, 270]);
export const VALID_UPS = new Set(['+y', '-y', '+z', '-z', '+x', '-x']);
const ANGLE_EPS_DEG = 1e-6;
const POSE_TOL_DEG = 1e-2;
const ROLL_TRANSFORM_TOL_DEG = 1e-3;
const MAX_REASONS = 12;

/* ───────────────────────── Small pure utilities ───────────────────────── */

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
}

export function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function cleanZero(v) {
  return Object.is(v, -0) ? 0 : v;
}

function round2(v) {
  return cleanZero(Math.round(v * 100) / 100);
}

function norm360(deg) {
  const r = deg % 360;
  return cleanZero(r < 0 ? r + 360 : r);
}

function angleDiffDeg(a, b) {
  let d = norm360(a) - norm360(b);
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return cleanZero(d);
}

function viewDirection(pose) {
  const a = (pose.az * Math.PI) / 180;
  const e = (pose.el * Math.PI) / 180;
  return [
    Math.sin(a) * Math.cos(e),
    Math.sin(e),
    Math.cos(a) * Math.cos(e),
  ];
}

function directionAngleDeg(v1, v2) {
  const dot = v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2];
  const clamped = Math.max(-1, Math.min(1, dot));
  return (Math.acos(clamped) * 180) / Math.PI;
}

function uniquePush(list, value) {
  if (typeof value === 'string' && value && !list.includes(value) && list.length < MAX_REASONS) {
    list.push(value);
  }
}

export function createIssueSink() {
  const errors = [];
  const warnings = [];
  const seenErrors = new Set();
  const seenWarnings = new Set();
  const push = (list, seen, code, msg, extra = {}) => {
    const item = { code: String(code), msg: String(msg) };
    if (typeof extra.groupId === 'string' && extra.groupId !== '') item.groupId = extra.groupId;
    if (typeof extra.partId === 'string' && extra.partId !== '') item.partId = extra.partId;
    if (typeof extra.photoId === 'string' && extra.photoId !== '') item.photoId = extra.photoId;
    if (typeof extra.trialId === 'string' && extra.trialId !== '') item.trialId = extra.trialId;
    const key = `${item.code}\u0000${item.msg}\u0000${item.groupId || ''}\u0000${item.partId || ''}\u0000${item.photoId || ''}\u0000${item.trialId || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push(item);
  };
  return {
    errors,
    warnings,
    error(code, msg, extra) { push(errors, seenErrors, code, msg, extra); },
    warn(code, msg, extra) { push(warnings, seenWarnings, code, msg, extra); },
  };
}

function makeUnionFind(size) {
  const parent = Array.from({ length: size }, (_, i) => i);
  const find = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let cur = x;
    while (parent[cur] !== cur) {
      const next = parent[cur];
      parent[cur] = r;
      cur = next;
    }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parent[rb] = ra;
    else parent[ra] = rb;
  };
  return { find, union };
}

/* ───────────────────────── Safe catalog & model normalization ───────────────────────── */

export function resolveCatalogPartsMap(catalog) {
  if (!isPlainObject(catalog)) return null;
  const raw = isPlainObject(catalog.parts) ? catalog.parts : catalog;
  const entries = Object.entries(raw);
  if (!entries.length) return null;
  const map = new Map();
  for (const [k, v] of entries) {
    if (!isPlainObject(v)) return null;
    map.set(k, v);
  }
  return map;
}

export function validateModel(model, catalogMap, sink) {
  const partsById = new Map();
  const indexById = new Map();
  if (!isPlainObject(model) || !Array.isArray(model.parts)) {
    sink.error('invalid-model', 'model 必须是包含 parts 数组的对象');
    return { valid: false, partsById, indexById, occupyingCount: 0 };
  }
  if (model.parts.length === 0) {
    sink.error('empty-model', 'model.parts 不能为空数组');
    return { valid: false, partsById, indexById, occupyingCount: 0 };
  }

  let occupyingCount = 0;
  let valid = true;
  for (let i = 0; i < model.parts.length; i++) {
    const p = model.parts[i];
    if (!isPlainObject(p) || typeof p.id !== 'string' || !p.id.trim()) {
      sink.error('invalid-model-part', `model.parts[${i}] 必须包含非空字符串 id`);
      valid = false;
      continue;
    }
    if (partsById.has(p.id)) {
      sink.error('duplicate-part-id', `模型零件 id 重复: ${p.id}`, { partId: p.id });
      valid = false;
      continue;
    }
    partsById.set(p.id, p);
    indexById.set(p.id, i);

    if (catalogMap) {
      const partKey = typeof p.part === 'string' ? p.part : '';
      const def = catalogMap.get(partKey);
      if (!def) {
        sink.error('incomplete-model-geometry', `零件 ${p.id} 的件号 ${partKey || '(空)'} 不在目录中`, { partId: p.id });
        valid = false;
        continue;
      }
      if (def.occupies === false) continue;
      let boxes;
      try {
        boxes = partBoxes(p, def);
      } catch (err) {
        sink.error('incomplete-model-geometry', `零件 ${p.id} 无法生成实体盒: ${err?.message ?? 'schema error'}`, { partId: p.id });
        valid = false;
        continue;
      }
      if (!Array.isArray(boxes) || !boxes.length) {
        sink.error('incomplete-model-geometry', `零件 ${p.id} 生成了空实体盒`, { partId: p.id });
        valid = false;
        continue;
      }
      occupyingCount += 1;
    }
  }
  if (catalogMap && valid && occupyingCount === 0) {
    sink.error('empty-model-geometry', '模型没有任何可栅格化的实体零件');
    valid = false;
  }
  return { valid, partsById, indexById, occupyingCount };
}

/* ───────────────────────── Mask boundary & warp helpers ───────────────────────── */

/**
 * Marks pixels sitting on the 1-pixel 4-connected silhouette boundary of `mask`
 * (either foreground pixels adjacent to background or background pixels adjacent to foreground).
 */
function buildMaskBoundary(mask, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      const v = mask[idx];
      if (
        (x > 0 && mask[idx - 1] !== v)
        || (x + 1 < w && mask[idx + 1] !== v)
        || (y > 0 && mask[idx - w] !== v)
        || (y + 1 < h && mask[idx + w] !== v)
      ) {
        out[idx] = 1;
      }
    }
  }
  return out;
}

function rectUnionArea(rects) {
  if (!rects || rects.length === 0) return 0;
  if (rects.length === 1) {
    const r = rects[0];
    return Math.max(0, r.maxX - r.minX) * Math.max(0, r.maxY - r.minY);
  }
  const xs = [];
  for (const r of rects) {
    if (r.maxX > r.minX && r.maxY > r.minY) xs.push(r.minX, r.maxX);
  }
  if (xs.length < 2) return 0;
  xs.sort((a, b) => a - b);
  let area = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    const x0 = xs[i];
    const x1 = xs[i + 1];
    if (x1 <= x0) continue;
    const intervals = [];
    for (const r of rects) {
      if (r.minX <= x0 && r.maxX >= x1 && r.maxY > r.minY) intervals.push([r.minY, r.maxY]);
    }
    if (!intervals.length) continue;
    intervals.sort((a, b) => a[0] - b[0]);
    let curY0 = intervals[0][0];
    let curY1 = intervals[0][1];
    let yLen = 0;
    for (let j = 1; j < intervals.length; j++) {
      if (intervals[j][0] <= curY1) {
        if (intervals[j][1] > curY1) curY1 = intervals[j][1];
      } else {
        yLen += curY1 - curY0;
        curY0 = intervals[j][0];
        curY1 = intervals[j][1];
      }
    }
    yLen += curY1 - curY0;
    area += (x1 - x0) * yLen;
  }
  return area;
}

/**
 * Counts raster silhouette pixels whose forward-mapped photo coordinate `(px, py)`
 * falls outside the `[0, w) x [0, h)` photo frame, converting to photo-pixel area via `scale^2`.
 */
function countOffCanvasPixels(raster, warpStep, w, h, targetSelector = -1) {
  const { offX, offY, rw, rh, mask, owners, targetTied, groupInternalTie } = raster;
  const { cx, cy, cosR, sinR, scale, dx, dy } = warpStep;
  const targetIdx = typeof targetSelector === 'number' ? targetSelector : -1;
  const targetIdxSet = targetSelector && targetSelector.targetIdxSet ? targetSelector.targetIdxSet : null;
  let offRaster = 0;
  let targetOffRaster = 0;

  for (let ly = 0; ly < rh; ly++) {
    const sy = offY + ly;
    const dmy = sy + 0.5 - cy;
    const row = ly * rw;
    const basePx = cx - sinR * dmy;
    const basePy = cy + cosR * dmy;
    for (let lx = 0; lx < rw; lx++) {
      const rIdx = row + lx;
      if (!mask[rIdx]) continue;
      const dmx = offX + lx + 0.5 - cx;
      const px = (basePx + cosR * dmx) * scale + dx;
      const py = (basePy + sinR * dmx) * scale + dy;
      if (px < 0 || px >= w || py < 0 || py >= h) {
        offRaster += 1;
        if (targetIdxSet) {
          const o = owners[rIdx];
          if (
            (o >= 0 && targetIdxSet.has(o))
            || (targetTied && targetTied[rIdx] === 1)
            || (groupInternalTie && groupInternalTie[rIdx] === 1)
          ) {
            targetOffRaster += 1;
          }
        } else if (targetIdx >= 0 && (owners[rIdx] === targetIdx || (targetTied && targetTied[rIdx] === 1))) {
          targetOffRaster += 1;
        }
      }
    }
  }

  const scale2 = scale * scale;
  let offPhoto = Math.round(offRaster * scale2);
  let targetOffPhoto = Math.round(targetOffRaster * scale2);

  if (raster.rasterBoundsExceeded) {
    if (targetIdxSet && Array.isArray(raster.targetMemberScreenBounds) && raster.targetMemberScreenBounds.length > 0) {
      const fullBounds = raster.targetMemberScreenBounds;
      const clippedBounds = [];
      const rx1 = offX + rw;
      const ry1 = offY + rh;
      for (const tb of fullBounds) {
        const ix0 = Math.max(tb.minX, offX);
        const ix1 = Math.min(tb.maxX, rx1);
        const iy0 = Math.max(tb.minY, offY);
        const iy1 = Math.min(tb.maxY, ry1);
        if (ix1 > ix0 && iy1 > iy0) {
          clippedBounds.push({ minX: ix0, maxX: ix1, minY: iy0, maxY: iy1 });
        }
      }
      const missingRasterArea = Math.max(0, rectUnionArea(fullBounds) - rectUnionArea(clippedBounds));
      if (missingRasterArea > 0 || clippedBounds.length < fullBounds.length) {
        const extraAnalytical = Math.max(1, Math.round(missingRasterArea * scale2));
        offPhoto += extraAnalytical;
        targetOffPhoto += extraAnalytical;
      }
    } else if (raster.targetScreenBounds) {
      const tb = raster.targetScreenBounds;
      const tbW = Math.max(0, tb.maxX - tb.minX);
      const tbH = Math.max(0, tb.maxY - tb.minY);
      const ovW = Math.max(0, Math.min(tb.maxX, offX + rw) - Math.max(tb.minX, offX));
      const ovH = Math.max(0, Math.min(tb.maxY, offY + rh) - Math.max(tb.minY, offY));
      const missingRasterArea = Math.max(0, tbW * tbH - ovW * ovH);
      const extraAnalytical = Math.max(1, Math.round(missingRasterArea * scale2));
      offPhoto += extraAnalytical;
      targetOffPhoto += extraAnalytical;
    }
  }

  return {
    offRaster,
    targetOffRaster,
    offPhoto,
    targetOffPhoto,
  };
}

/**
 * Exact inverse-lookup warp of a baseline `[0,w)×[0,h)` raster using Phase 35's
 * `buildWarpTransformStep`.
 */
function warpBaselineExact(baseRaster, warpStep, w, h) {
  const { ux, vx, uy, vy, sxBase, syBase } = warpStep;
  const n = w * h;
  const owners = new Int32Array(n).fill(-1);
  const mask = new Uint8Array(n);
  let inFrameFg = 0;

  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
        const rIdx = sy * w + sx;
        owners[row + x] = baseRaster.owners[rIdx];
        if (baseRaster.mask[rIdx]) {
          mask[row + x] = 1;
          inFrameFg += 1;
        }
      }
      sxF += ux;
      syF += uy;
    }
  }
  return { owners, mask, inFrameFg };
}

/* ───────────────────────── Context validation & baseline preparation ───────────────────────── */

export function prepareContexts(model, catalog, catalogMap, contexts, th, sink) {
  const prepared = [];
  if (!Array.isArray(contexts)) {
    sink.error('invalid-contexts', 'contexts 必须是 { frame, registration } 数组');
    return { prepared, valid: false, duplicateShaViews: 0 };
  }
  if (contexts.length > th.maxContexts) {
    sink.error('contexts-budget-exceeded', `contexts 数量超出上限 ${th.maxContexts}（收到 ${contexts.length}）`);
    return { prepared, valid: false, duplicateShaViews: 0 };
  }

  const seenPhotoIds = new Set();
  const seenShaFirst = new Map();
  let duplicateShaViews = 0;

  for (let i = 0; i < contexts.length; i++) {
    const raw = contexts[i];
    if (!isPlainObject(raw)) {
      sink.error('invalid-context', `contexts[${i}] 必须是包含 frame 与 registration 的对象`);
      continue;
    }
    const frame = raw.frame;
    const reg = raw.registration;
    if (!isPlainObject(frame)) {
      sink.error('invalid-frame', `contexts[${i}].frame 必须是对象`);
      continue;
    }
    if (!isPlainObject(reg)) {
      sink.error('invalid-registration', `contexts[${i}].registration 必须是对象`);
      continue;
    }

    const photoId = typeof frame.photoId === 'string' && frame.photoId.trim() ? frame.photoId.trim() : null;
    if (!photoId) {
      sink.error('invalid-photo-id', `contexts[${i}].frame.photoId 必须是非空字符串`);
      continue;
    }
    if (seenPhotoIds.has(photoId)) {
      sink.error('duplicate-photo-id', `contexts 中存在重复的 photoId: ${photoId}`, { photoId });
      continue;
    }
    seenPhotoIds.add(photoId);

    const sha256 = typeof frame.sha256 === 'string' && HEX64_LOWER.test(frame.sha256) ? frame.sha256 : null;
    if (!sha256) {
      sink.error('invalid-sha256', `frame.sha256 必须是 64 位小写十六进制（${photoId}）`, { photoId });
      continue;
    }

    const kind = typeof frame.kind === 'string' ? frame.kind : '';
    if (!ALLOWED_KINDS.has(kind)) {
      sink.error('unsupported-photo-kind', `frame.kind 非法（${kind || '(空)'}），仅支持 exterior/top/bottom`, { photoId });
      continue;
    }

    const { w, h } = frame;
    const dimsOk = Number.isInteger(w) && Number.isInteger(h)
      && w >= VISIBILITY_LIMITS.minResolution && h >= VISIBILITY_LIMITS.minResolution
      && w <= VISIBILITY_LIMITS.maxResolution && h <= VISIBILITY_LIMITS.maxResolution
      && w * h <= VISIBILITY_LIMITS.maxPixels;
    if (!dimsOk) {
      sink.error('invalid-frame-dimensions', `frame 尺寸非法（${w}×${h}），要求 ${VISIBILITY_LIMITS.minResolution}..${VISIBILITY_LIMITS.maxResolution}`, { photoId });
      continue;
    }

    if (!isFiniteNum(frame.az) || !isFiniteNum(frame.el) || Math.abs(frame.el) > 90 + 1e-9) {
      sink.error('invalid-frame-pose', `frame.az / frame.el 非法（${photoId}）`, { photoId });
      continue;
    }
    const frameRoll = frame.roll === undefined || frame.roll === null ? 0 : frame.roll;
    if (!isFiniteNum(frameRoll)) {
      sink.error('invalid-frame-pose', `frame.roll 必须是有限数值（${photoId}）`, { photoId });
      continue;
    }
    if (frame.degraded !== undefined && typeof frame.degraded !== 'boolean') {
      sink.error('invalid-frame-degraded', `frame.degraded 必须是布尔值（${photoId}）`, { photoId });
      continue;
    }

    if (!(frame.mask instanceof Uint8Array) || frame.mask.length !== w * h) {
      sink.error('invalid-frame-mask', `frame.mask 必须是长度为 ${w * h} 的 Uint8Array（${photoId}）`, { photoId });
      continue;
    }
    let photoFgPixels = 0;
    let badMaskVal = false;
    for (let p = 0; p < frame.mask.length; p++) {
      const mv = frame.mask[p];
      if (mv !== 0 && mv !== 1) { badMaskVal = true; break; }
      if (mv === 1) photoFgPixels += 1;
    }
    if (badMaskVal) {
      sink.error('invalid-mask-values', `frame.mask 仅允许 0/1 二值（${photoId}）`, { photoId });
      continue;
    }

    // Registration binding provenance checks
    if (typeof reg.photoId !== 'string' || reg.photoId.trim() !== photoId) {
      sink.error('registration-photo-id-mismatch', `registration.photoId 与 frame.photoId 不一致（${photoId}）`, { photoId });
      continue;
    }
    if (typeof reg.sha256 !== 'string' || !HEX64_LOWER.test(reg.sha256) || reg.sha256 !== sha256) {
      sink.error('registration-sha256-mismatch', `registration.sha256 与 frame.sha256 不一致（${photoId}）`, { photoId });
      continue;
    }
    if (reg.kind !== undefined && reg.kind !== kind) {
      sink.error('registration-kind-mismatch', `registration.kind 与 frame.kind 不一致（${photoId}）`, { photoId });
      continue;
    }
    if (reg.w !== w || reg.h !== h) {
      sink.error('registration-dimension-mismatch', `registration 尺寸与 frame 不一致（${photoId}）`, { photoId });
      continue;
    }
    if (reg.status !== 'registered' && reg.status !== 'uncertain') {
      sink.error('invalid-registration-status', `registration.status 非法（${photoId}）`, { photoId });
      continue;
    }

    if (seenShaFirst.has(sha256)) {
      duplicateShaViews += 1;
      sink.warn('duplicate-photo-sha', `视角 ${photoId} 与 ${seenShaFirst.get(sha256)} 共享同一 sha256，合并为同一独立视角组`, { photoId });
    } else {
      seenShaFirst.set(sha256, photoId);
    }

    const baseCtx = {
      index: i,
      photoId,
      sha256,
      kind,
      w,
      h,
      pose: { az: norm360(frame.az), el: cleanZero(frame.el), roll: cleanZero(frameRoll) },
      direction: null,
      usable: false,
      unusableReasons: [],
      independenceGroup: null,
      photoMask: frame.mask,
      photoFgPixels,
      baselineFrame: null,
      baseRaster: null,
      warpStep: null,
      baseOwners: null,
      baseMask: null,
      baseIds: [],
      baseErrIn: 0,
      baseOffCanvasPhoto: 0,
      baseInFrameFg: 0,
      photoBoundaryMask: null,
      baseBoundaryMask: null,
    };

    if (frame.degraded === true) {
      baseCtx.unusableReasons.push('degraded-frame');
      sink.warn('degraded-frame', `视角 ${photoId} 为降级帧，不参与几何残差支持`, { photoId });
      prepared.push(baseCtx);
      continue;
    }
    if (reg.status !== 'registered') {
      baseCtx.unusableReasons.push('registration-uncertain');
      sink.warn('registration-uncertain', `视角 ${photoId} 配准状态为 uncertain，不参与几何残差支持`, { photoId });
      prepared.push(baseCtx);
      continue;
    }
    if (photoFgPixels === 0 || photoFgPixels === w * h) {
      baseCtx.unusableReasons.push('degenerate-photo-mask');
      sink.warn('degenerate-photo-mask', `视角 ${photoId} 照片掩膜为空或铺满整帧，不参与几何残差支持`, { photoId });
      prepared.push(baseCtx);
      continue;
    }

    // Validate registered pose & transform
    const rp = reg.pose;
    if (!isPlainObject(rp) || !isFiniteNum(rp.az) || !isFiniteNum(rp.el) || !isFiniteNum(rp.roll) || Math.abs(rp.el) > 90 + 1e-9) {
      sink.error('invalid-registration-pose', `已配准视角 ${photoId} 缺少合法 pose { az, el, roll }`, { photoId });
      baseCtx.unusableReasons.push('invalid-registration-pose');
      prepared.push(baseCtx);
      continue;
    }
    const tr = reg.transform;
    if (!isPlainObject(tr) || !isFiniteNum(tr.scale) || !(tr.scale > 0) || !isFiniteNum(tr.dx) || !isFiniteNum(tr.dy) || !isFiniteNum(tr.roll)) {
      sink.error('invalid-registration-transform', `已配准视角 ${photoId} 缺少合法 transform { scale, dx, dy, roll }`, { photoId });
      baseCtx.unusableReasons.push('invalid-registration-transform');
      prepared.push(baseCtx);
      continue;
    }

    // Pose provenance consistency checks against Phase 35 invariants
    if (Math.abs(angleDiffDeg(rp.roll, tr.roll)) > ROLL_TRANSFORM_TOL_DEG) {
      sink.error('pose-transform-roll-mismatch', `视角 ${photoId} 的 registration.pose.roll 与 transform.roll 不一致`, { photoId });
      baseCtx.unusableReasons.push('pose-transform-roll-mismatch');
      prepared.push(baseCtx);
      continue;
    }
    if (Math.abs(rp.el - frame.el) > POSE_TOL_DEG) {
      sink.error('pose-elevation-mismatch', `视角 ${photoId} 的配准俯仰角与照片声明不一致`, { photoId });
      baseCtx.unusableReasons.push('pose-elevation-mismatch');
      prepared.push(baseCtx);
      continue;
    }
    if (kind === 'exterior') {
      if (Math.abs(angleDiffDeg(rp.az, frame.az)) > REGISTRATION_THRESHOLDS.maxCommonYawDeg + POSE_TOL_DEG) {
        sink.error('pose-azimuth-out-of-bounds', `外景视角 ${photoId} 的方位角偏置超出 Phase 35 上限 ±${REGISTRATION_THRESHOLDS.maxCommonYawDeg}°`, { photoId });
        baseCtx.unusableReasons.push('pose-azimuth-out-of-bounds');
        prepared.push(baseCtx);
        continue;
      }
    } else if (Math.abs(angleDiffDeg(rp.az, frame.az)) > POSE_TOL_DEG) {
      sink.error('pose-azimuth-mismatch', `顶/底视角 ${photoId} 的方位角不得偏离声明值`, { photoId });
      baseCtx.unusableReasons.push('pose-azimuth-mismatch');
      prepared.push(baseCtx);
      continue;
    }
    if (frame.rollLocked === true && Math.abs(angleDiffDeg(rp.roll, frameRoll)) > POSE_TOL_DEG) {
      sink.error('pose-roll-lock-violated', `视角 ${photoId} 声明了 rollLocked=true，但配准滚转角与声明值不一致`, { photoId });
      baseCtx.unusableReasons.push('pose-roll-lock-violated');
      prepared.push(baseCtx);
      continue;
    }

    if (!(reg.owners instanceof Int32Array) || reg.owners.length !== w * h) {
      sink.error('invalid-registration-owners', `视角 ${photoId} 的 registration.owners 必须是长度为 ${w * h} 的 Int32Array`, { photoId });
      baseCtx.unusableReasons.push('invalid-registration-owners');
      prepared.push(baseCtx);
      continue;
    }
    if (!Array.isArray(reg.ids) || !reg.ids.every((id) => typeof id === 'string' && id.length > 0)) {
      sink.error('invalid-registration-ids', `视角 ${photoId} 的 registration.ids 必须是非空字符串数组`, { photoId });
      baseCtx.unusableReasons.push('invalid-registration-ids');
      prepared.push(baseCtx);
      continue;
    }

    // Build fixed orthographic baseline frame & reproduce registration.owners bit-for-bit
    let baselineFrame;
    let baseRaster;
    try {
      baselineFrame = createBaselineProjectionFrame(model, catalog, {
        az: rp.az,
        el: rp.el,
        w,
        h,
        pad: REGISTER_PAD,
      });
      baseRaster = projectVisibleOwnersWithFrame(model, catalog, baselineFrame, { allowExpand: false });
    } catch (err) {
      sink.error('baseline-projection-failed', `视角 ${photoId} 基准模型投影失败: ${err?.message ?? 'error'}`, { photoId });
      baseCtx.unusableReasons.push('baseline-projection-failed');
      prepared.push(baseCtx);
      continue;
    }

    // Check unresolved geometry in baseline
    const unresolvedGeom = baseRaster.issues.filter((iss) => {
      const def = catalogMap.get(iss.part);
      return !(def && def.occupies === false && iss.issue === 'no-geometry');
    });
    if (unresolvedGeom.length > 0) {
      sink.error('incomplete-model-geometry', `基准模型存在未解析几何的零件（${unresolvedGeom[0].id}: ${unresolvedGeom[0].issue}）`, {
        photoId,
        partId: unresolvedGeom[0].id,
      });
      baseCtx.unusableReasons.push('incomplete-model-geometry');
      prepared.push(baseCtx);
      continue;
    }

    // Verify registration.ids matches baseline raster ids
    if (reg.ids.length !== baseRaster.ids.length || reg.ids.some((id, idx) => id !== baseRaster.ids[idx])) {
      sink.error('baseline-ids-mismatch', `视角 ${photoId} 的 registration.ids 与当前基准模型零件序列不一致（模型来源不匹配）`, { photoId });
      baseCtx.unusableReasons.push('baseline-ids-mismatch');
      prepared.push(baseCtx);
      continue;
    }

    const warpStep = buildWarpTransformStep(w, h, tr);
    const warpedBase = warpBaselineExact(baseRaster, warpStep, w, h);

    let ownerMismatchPixels = 0;
    for (let p = 0; p < warpedBase.owners.length; p++) {
      if (warpedBase.owners[p] !== reg.owners[p]) ownerMismatchPixels += 1;
    }
    if (ownerMismatchPixels > 0) {
      sink.error('baseline-alignment-mismatch', `视角 ${photoId} 在固定基准相机下复现的 owners 与 registration.owners 存在 ${ownerMismatchPixels} 像素不一致`, { photoId });
      baseCtx.unusableReasons.push('baseline-alignment-mismatch');
      prepared.push(baseCtx);
      continue;
    }

    if (warpedBase.inFrameFg === 0) {
      baseCtx.unusableReasons.push('empty-baseline-projection');
      sink.warn('empty-baseline-projection', `视角 ${photoId} 的基准模型投影在画面内为空`, { photoId });
      prepared.push(baseCtx);
      continue;
    }

    let baseErrIn = 0;
    for (let p = 0; p < warpedBase.mask.length; p++) {
      if (warpedBase.mask[p] !== frame.mask[p]) baseErrIn += 1;
    }

    const baseOff = countOffCanvasPixels(baseRaster, warpStep, w, h, -1);

    baseCtx.pose = { az: norm360(rp.az), el: cleanZero(rp.el), roll: cleanZero(rp.roll) };
    baseCtx.direction = viewDirection(baseCtx.pose);
    baseCtx.usable = true;
    baseCtx.baselineFrame = baselineFrame;
    baseCtx.baseRaster = baseRaster;
    baseCtx.warpStep = warpStep;
    baseCtx.baseOwners = warpedBase.owners;
    baseCtx.baseMask = warpedBase.mask;
    baseCtx.baseIds = baseRaster.ids;
    baseCtx.baseErrIn = baseErrIn;
    baseCtx.baseOffCanvasPhoto = baseOff.offPhoto;
    baseCtx.baseInFrameFg = warpedBase.inFrameFg;
    baseCtx.photoBoundaryMask = buildMaskBoundary(frame.mask, w, h);
    baseCtx.baseBoundaryMask = buildMaskBoundary(warpedBase.mask, w, h);
    prepared.push(baseCtx);
  }

  // Assign deterministic independence groups across usable views (SHA-256 + unit-sphere <= 20 deg)
  const usableList = prepared.filter((c) => c.usable);
  const uf = makeUnionFind(usableList.length);
  for (let i = 0; i < usableList.length; i++) {
    const a = usableList[i];
    for (let j = i + 1; j < usableList.length; j++) {
      const b = usableList[j];
      const sameSha = a.sha256 === b.sha256;
      const nearDir = directionAngleDeg(a.direction, b.direction) <= th.viewSameDirectionDeg + ANGLE_EPS_DEG;
      if (sameSha || nearDir) uf.union(i, j);
    }
  }
  const rootToGroup = new Map();
  let nextGroup = 1;
  for (let i = 0; i < usableList.length; i++) {
    const root = uf.find(i);
    if (!rootToGroup.has(root)) rootToGroup.set(root, nextGroup++);
    usableList[i].independenceGroup = rootToGroup.get(root);
  }

  return {
    prepared,
    independentViewGroups: rootToGroup.size,
    duplicateShaViews,
  };
}

/* ───────────────────────── Trial validation & single-instance replay ───────────────────────── */

function poseFieldMatches(before, original) {
  if (before.part !== undefined && before.part !== original.part) return false;
  if (before.at !== undefined) {
    if (!Array.isArray(before.at) || before.at.length !== 3 || !before.at.every(isFiniteNum)) return false;
    if (!Array.isArray(original.at) || original.at.length !== 3) return false;
    for (let k = 0; k < 3; k++) {
      if (Math.abs(before.at[k] - original.at[k]) > 1e-6) return false;
    }
  }
  if (before.rot !== undefined && before.rot !== (original.rot ?? 0)) return false;
  if (before.up !== undefined && before.up !== (original.up ?? '+y')) return false;
  if (before.snot !== undefined && before.snot !== original.snot) return false;
  return true;
}

function validateAndBuildCandidate(trial, tIdx, model, modelInfo, catalogMap, seenTrialIds, sink) {
  if (!isPlainObject(trial)) {
    sink.error('malformed-trial', `trials[${tIdx}] 必须是对象`);
    return { valid: false, trialId: `trial#${tIdx + 1}`, partId: '', errorCode: 'malformed-trial' };
  }

  const trialId = typeof trial.trialId === 'string' && trial.trialId.trim() ? trial.trialId.trim() : null;
  const partIdRaw = typeof trial.partId === 'string' && trial.partId.trim() ? trial.partId.trim() : null;

  if (!trialId) {
    sink.error('invalid-trial-id', `trials[${tIdx}] 缺少非空字符串 trialId`, { partId: partIdRaw ?? undefined });
    return { valid: false, trialId: `trial#${tIdx + 1}`, partId: partIdRaw ?? '', errorCode: 'invalid-trial-id' };
  }
  if (seenTrialIds.has(trialId)) {
    sink.error('duplicate-trial-id', `存在重复的 trialId: ${trialId}`, { trialId, partId: partIdRaw ?? undefined });
    return { valid: false, trialId, partId: partIdRaw ?? '', errorCode: 'duplicate-trial-id' };
  }
  seenTrialIds.add(trialId);

  if (!partIdRaw || !modelInfo.partsById.has(partIdRaw)) {
    sink.error('unknown-trial-part', `trial ${trialId} 引用了模型中不存在的零件 id: ${partIdRaw ?? '(空)'}`, {
      trialId,
      partId: partIdRaw ?? undefined,
    });
    return { valid: false, trialId, partId: partIdRaw ?? '', errorCode: 'unknown-trial-part' };
  }

  if (trial.status !== 'feasible') {
    sink.error('non-feasible-trial', `trial ${trialId} 的 status 为 ${JSON.stringify(trial.status)}，仅允许评估 feasible 候选`, {
      trialId,
      partId: partIdRaw,
    });
    return { valid: false, trialId, partId: partIdRaw, errorCode: 'non-feasible-trial' };
  }

  if (trial.kind !== undefined && !ALLOWED_TRIAL_KINDS.has(trial.kind)) {
    sink.error('invalid-trial-kind', `trial ${trialId} 的 kind 非法: ${JSON.stringify(trial.kind)}`, {
      trialId,
      partId: partIdRaw,
    });
    return { valid: false, trialId, partId: partIdRaw, errorCode: 'invalid-trial-kind' };
  }

  const original = modelInfo.partsById.get(partIdRaw);
  if (trial.before !== undefined) {
    if (!isPlainObject(trial.before) || !poseFieldMatches(trial.before, original)) {
      sink.error('trial-before-mismatch', `trial ${trialId} 的 before 姿态与基准模型中零件 ${partIdRaw} 不一致`, {
        trialId,
        partId: partIdRaw,
      });
      return { valid: false, trialId, partId: partIdRaw, errorCode: 'trial-before-mismatch' };
    }
  }

  if (!isPlainObject(trial.after)) {
    sink.error('invalid-trial-after', `trial ${trialId} 缺少合法的 after 姿态对象`, { trialId, partId: partIdRaw });
    return { valid: false, trialId, partId: partIdRaw, errorCode: 'invalid-trial-after' };
  }

  if (Object.prototype.hasOwnProperty.call(trial.after, 'id') && trial.after.id !== partIdRaw) {
    sink.error('trial-mutates-id', `trial ${trialId} 试图修改零件 id（禁止更改实例标识）`, { trialId, partId: partIdRaw });
    return { valid: false, trialId, partId: partIdRaw, errorCode: 'trial-mutates-id' };
  }
  if (Object.prototype.hasOwnProperty.call(trial.after, 'color') && trial.after.color !== original.color) {
    sink.error('trial-recolor-forbidden', `trial ${trialId} 试图修改零件颜色（几何对比严禁改色）`, { trialId, partId: partIdRaw });
    return { valid: false, trialId, partId: partIdRaw, errorCode: 'trial-recolor-forbidden' };
  }

  // Contract: overlay original via `{ ...original, ...trial.after }` without mutating inputs
  const candPart = { ...original, ...trial.after, id: original.id, color: original.color };
  if (typeof candPart.part !== 'string' || !candPart.part.trim() || !catalogMap.has(candPart.part)) {
    sink.error('unknown-candidate-part', `trial ${trialId} 的候选件号 ${String(candPart.part ?? '(空)')} 不在目录中`, {
      trialId,
      partId: partIdRaw,
    });
    return { valid: false, trialId, partId: partIdRaw, errorCode: 'unknown-candidate-part' };
  }
  if (!Array.isArray(candPart.at) || candPart.at.length !== 3 || !candPart.at.every(isFiniteNum)) {
    sink.error('invalid-candidate-at', `trial ${trialId} 的候选坐标 at 非法`, { trialId, partId: partIdRaw });
    return { valid: false, trialId, partId: partIdRaw, errorCode: 'invalid-candidate-at' };
  }
  candPart.at = [candPart.at[0], candPart.at[1], candPart.at[2]];

  if (candPart.rot !== undefined && candPart.rot !== null && !VALID_ROTS.has(candPart.rot)) {
    sink.error('invalid-candidate-rot', `trial ${trialId} 的候选旋转角 rot 非法（要求 0/90/180/270）`, { trialId, partId: partIdRaw });
    return { valid: false, trialId, partId: partIdRaw, errorCode: 'invalid-candidate-rot' };
  }
  if (candPart.up !== undefined && candPart.up !== null && !VALID_UPS.has(candPart.up)) {
    sink.error('invalid-candidate-up', `trial ${trialId} 的候选朝向 up 非法`, { trialId, partId: partIdRaw });
    return { valid: false, trialId, partId: partIdRaw, errorCode: 'invalid-candidate-up' };
  }
  if (candPart.snot !== undefined && candPart.snot !== null && (!isFiniteNum(candPart.snot) || candPart.snot < 0)) {
    sink.error('invalid-candidate-snot', `trial ${trialId} 的候选 snot 深度非法`, { trialId, partId: partIdRaw });
    return { valid: false, trialId, partId: partIdRaw, errorCode: 'invalid-candidate-snot' };
  }

  const candDef = catalogMap.get(candPart.part);
  if (candDef.occupies === false) {
    sink.error('invalid-candidate-geometry', `trial ${trialId} 的候选件号 ${candPart.part} 不占实体空间`, { trialId, partId: partIdRaw });
    return { valid: false, trialId, partId: partIdRaw, errorCode: 'invalid-candidate-geometry' };
  }
  let candBoxes;
  try {
    candBoxes = partBoxes(candPart, candDef);
  } catch (err) {
    sink.error('invalid-candidate-geometry', `trial ${trialId} 无法生成候选实体盒: ${err?.message ?? 'schema error'}`, { trialId, partId: partIdRaw });
    return { valid: false, trialId, partId: partIdRaw, errorCode: 'invalid-candidate-geometry' };
  }
  if (!Array.isArray(candBoxes) || !candBoxes.length) {
    sink.error('invalid-candidate-geometry', `trial ${trialId} 生成了空候选实体盒`, { trialId, partId: partIdRaw });
    return { valid: false, trialId, partId: partIdRaw, errorCode: 'invalid-candidate-geometry' };
  }

  const targetModelIdx = modelInfo.indexById.get(partIdRaw);
  const candModel = {
    ...model,
    parts: model.parts.map((p, idx) => (idx === targetModelIdx ? candPart : p)),
  };
  return { valid: true, trialId, partId: partIdRaw, candModel };
}

/* ───────────────────────── Per-view & multi-view comparison ───────────────────────── */

export function evaluateTargetOnView(ctx, candModel, catalog, targetSpec, th) {
  if (!ctx.usable) {
    return {
      photoId: ctx.photoId,
      sha256: ctx.sha256,
      kind: ctx.kind,
      independenceGroup: null,
      pose: { ...ctx.pose },
      beforeError: 0,
      afterError: 0,
      gainedPixels: 0,
      lostPixels: 0,
      netPixels: 0,
      changedPixels: 0,
      uncertaintyPixels: 0,
      baseUniquePixels: 0,
      baseTiePixels: 0,
      candUniquePixels: 0,
      candUniqueFgPixels: 0,
      candTiePixels: 0,
      clippedPixels: 0,
      targetOffCanvasPixels: 0,
      clipped: false,
      degenerate: false,
      unattributed: false,
      verdict: 'unusable',
      reasons: ctx.unusableReasons.slice(),
    };
  }

  const { w, h, photoMask, photoFgPixels, baseOwners, baseMask, baseIds, baseErrIn, photoBoundaryMask, baseBoundaryMask } = ctx;
  const isGroup = Array.isArray(targetSpec?.memberIds);
  const singlePartId = isGroup ? null : targetSpec.partId;
  const singleTargetIdx = isGroup ? -1 : baseIds.indexOf(singlePartId);
  const memberIds = isGroup ? targetSpec.memberIds : [singlePartId];
  const targetIdxSet = new Set();
  const memberIdxByRasterIdx = new Map();
  for (let m = 0; m < memberIds.length; m++) {
    const idx = baseIds.indexOf(memberIds[m]);
    if (idx >= 0) {
      targetIdxSet.add(idx);
      memberIdxByRasterIdx.set(idx, m);
    }
  }

  let candRaster;
  try {
    candRaster = projectVisibleOwnersWithFrame(
      candModel,
      catalog,
      ctx.baselineFrame,
      isGroup
        ? { allowExpand: true, targetPartIds: memberIds }
        : { allowExpand: true, targetPartId: singlePartId },
    );
  } catch {
    return {
      photoId: ctx.photoId,
      sha256: ctx.sha256,
      kind: ctx.kind,
      independenceGroup: ctx.independenceGroup,
      pose: { ...ctx.pose },
      beforeError: baseErrIn,
      afterError: baseErrIn,
      gainedPixels: 0,
      lostPixels: 0,
      netPixels: 0,
      changedPixels: 0,
      uncertaintyPixels: 0,
      baseUniquePixels: 0,
      baseTiePixels: 0,
      candUniquePixels: 0,
      candUniqueFgPixels: 0,
      candTiePixels: 0,
      clippedPixels: 0,
      targetOffCanvasPixels: 0,
      clipped: false,
      degenerate: true,
      unattributed: false,
      verdict: 'unusable',
      reasons: ['candidate-projection-failed'],
    };
  }

  let idsMatch = !candRaster.degenerate && candRaster.ids.length === baseIds.length;
  if (idsMatch) {
    if (isGroup) {
      for (const mId of memberIds) {
        const bIdx = baseIds.indexOf(mId);
        const cIdx = candRaster.ids.indexOf(mId);
        if (bIdx < 0 || cIdx !== bIdx) { idsMatch = false; break; }
      }
    } else {
      const candTargetIdx = candRaster.ids.indexOf(singlePartId);
      if (candTargetIdx < 0 || candTargetIdx !== singleTargetIdx) idsMatch = false;
    }
  }
  if (!idsMatch) {
    return {
      photoId: ctx.photoId,
      sha256: ctx.sha256,
      kind: ctx.kind,
      independenceGroup: ctx.independenceGroup,
      pose: { ...ctx.pose },
      beforeError: baseErrIn,
      afterError: baseErrIn,
      gainedPixels: 0,
      lostPixels: 0,
      netPixels: 0,
      changedPixels: 0,
      uncertaintyPixels: 0,
      baseUniquePixels: 0,
      baseTiePixels: 0,
      candUniquePixels: 0,
      candUniqueFgPixels: 0,
      candTiePixels: 0,
      clippedPixels: 0,
      targetOffCanvasPixels: 0,
      clipped: false,
      degenerate: true,
      unattributed: false,
      verdict: 'unusable',
      reasons: ['degenerate-candidate-projection'],
    };
  }

  const { offX, offY, rw, rh, owners: cOwners, mask: cMask, targetTied: cTied, groupInternalTie: cGroupTie } = candRaster;
  const { ux, vx, uy, vy, sxBase, syBase, scale } = ctx.warpStep;

  let candErrIn = 0;
  let candInFrameFg = 0;
  let gainedIn = 0;
  let lostIn = 0;
  let unattributedGained = 0;
  let uncertainGained = 0;
  let uncertainLost = 0;
  let baseUniquePixels = 0;
  let candUniquePixels = 0;
  let candUniqueFgPixels = 0;
  let candTiePixels = 0;
  let baseWarpedTiePixels = 0;
  const memberCandFg = isGroup ? new Int32Array(memberIds.length) : null;
  const memberRemovedGained = isGroup ? new Int32Array(memberIds.length) : null;

  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      const lx = sx - offX;
      const ly = sy - offY;

      let co = -1;
      let cm = 0;
      let ct = 0;
      let cgTie = 0;
      if (lx >= 0 && lx < rw && ly >= 0 && ly < rh) {
        const rIdx = ly * rw + lx;
        co = cOwners[rIdx];
        cm = cMask[rIdx];
        if (cTied) ct = cTied[rIdx];
        if (cGroupTie) cgTie = cGroupTie[rIdx];
      }

      const pm = photoMask[idx];
      const bm = baseMask[idx];
      const bo = baseOwners[idx];

      if (cm === 1) candInFrameFg += 1;
      if (bo === -2) baseWarpedTiePixels += 1;
      const boIsTarget = isGroup ? (bo >= 0 && targetIdxSet.has(bo)) : bo === singleTargetIdx;
      const coIsTarget = isGroup
        ? ((co >= 0 && targetIdxSet.has(co)) || cgTie === 1)
        : co === singleTargetIdx;
      if (boIsTarget) baseUniquePixels += 1;
      if (coIsTarget) {
        candUniquePixels += 1;
        if (pm === 1) candUniqueFgPixels += 1;
      }
      if (isGroup && co >= 0 && pm === 1) {
        const localIdx = memberIdxByRasterIdx.get(co);
        if (localIdx !== undefined) memberCandFg[localIdx] += 1;
      }
      if (ct === 1) candTiePixels += 1;

      const eBefore = bm !== pm ? 1 : 0;
      const eAfter = cm !== pm ? 1 : 0;
      candErrIn += eAfter;

      if (bm !== cm) {
        const isUncertain = photoBoundaryMask[idx] === 1 && baseBoundaryMask[idx] === 1;
        if (eBefore === 1 && eAfter === 0) {
          // For groups, bm===1 && cm===0 guarantees no bystander covered (sx, sy) in baseline,
          // so bo===-2 at a cleared pixel can only be an internal tie among group members.
          const attributable = (bm === 1 && cm === 0 && (boIsTarget || (isGroup && bo === -2)))
            || (bm === 0 && cm === 1 && coIsTarget);
          if (attributable) {
            gainedIn += 1;
            if (isUncertain) uncertainGained += 1;
            if (isGroup && bm === 1 && cm === 0 && bo >= 0) {
              const localIdx = memberIdxByRasterIdx.get(bo);
              if (localIdx !== undefined) memberRemovedGained[localIdx] += 1;
            }
          } else {
            unattributedGained += 1;
          }
        } else if (eBefore === 0 && eAfter === 1) {
          lostIn += 1;
          if (isUncertain) uncertainLost += 1;
        }
      }

      sxF += ux;
      syF += uy;
    }
  }

  let baseTiePixels = 0;
  if (isGroup) {
    let sumMemberTies = 0;
    for (const tidx of targetIdxSet) sumMemberTies += ctx.baseRaster.tiePixels[tidx] || 0;
    if (sumMemberTies > 0) {
      baseTiePixels = Math.min(baseWarpedTiePixels, Math.round(sumMemberTies * scale * scale));
    }
  } else {
    baseTiePixels = ctx.baseRaster.tiePixels[singleTargetIdx] > 0
      ? Math.round(ctx.baseRaster.tiePixels[singleTargetIdx] * scale * scale)
      : 0;
  }

  const candOff = countOffCanvasPixels(
    candRaster,
    ctx.warpStep,
    w,
    h,
    isGroup ? { targetIdxSet } : singleTargetIdx,
  );
  const extraOffCanvas = Math.max(0, candOff.offPhoto - ctx.baseOffCanvasPhoto);
  const totalCandFg = candInFrameFg + candOff.offPhoto;
  const candClippedRatio = totalCandFg > 0 ? candOff.offPhoto / totalCandFg : 0;
  const candidateClipped = candRaster.rasterBoundsExceeded
    || candOff.targetOffPhoto > 0
    || extraOffCanvas > 0
    || (candClippedRatio > th.maxClippedRatio && candOff.offPhoto > ctx.baseOffCanvasPhoto);

  // Full-support accounting: extra off-canvas pixels count as error & loss consistently.
  const beforeError = baseErrIn;
  const afterError = candErrIn + extraOffCanvas;
  const gainedPixels = gainedIn;
  const lostPixels = lostIn + extraOffCanvas;
  const netPixels = gainedPixels - lostPixels;
  const changedPixels = gainedPixels + lostPixels;
  const uncertaintyPixels = uncertainGained + uncertainLost;

  const supportFloor = Math.max(th.minSupportNetPixels, Math.ceil(photoFgPixels * th.minSupportFgRatio));
  const regressFloor = Math.max(th.minRegressNetPixels, Math.ceil(photoFgPixels * th.minRegressFgRatio));
  const supportUncertaintyFloor = Math.ceil(uncertaintyPixels * th.supportBoundaryUncertaintyFactor);
  const regressUncertaintyFloor = Math.floor(uncertaintyPixels * th.regressBoundaryUncertaintyFactor);

  let hasHiddenRemovedMember = false;
  if (isGroup) {
    for (let m = 0; m < memberIds.length; m++) {
      if (memberRemovedGained[m] > 0 && memberCandFg[m] === 0) {
        hasHiddenRemovedMember = true;
        break;
      }
    }
  }

  const reasons = [];
  let verdict = 'neutral';

  if (unattributedGained > 0) {
    uniquePush(reasons, 'unattributed-silhouette-change');
    verdict = 'unusable';
  } else if (candidateClipped) {
    uniquePush(reasons, 'candidate-clipped-off-canvas');
    if (candRaster.rasterBoundsExceeded) uniquePush(reasons, 'raster-bounds-exceeded');
    const loss = -netPixels;
    if (loss >= regressFloor && loss > regressUncertaintyFloor) {
      uniquePush(reasons, 'silhouette-error-increased');
      verdict = 'regression';
    } else {
      verdict = 'unusable';
    }
  } else if (changedPixels === 0) {
    if (baseUniquePixels === 0 && candUniquePixels === 0) {
      uniquePush(reasons, (baseTiePixels > 0 || candTiePixels > 0) ? 'tied-only-evidence' : 'part-occluded');
    } else {
      uniquePush(reasons, 'identical-projection');
    }
    verdict = 'neutral';
  } else if (netPixels < 0) {
    const loss = -netPixels;
    if (loss >= regressFloor && loss > regressUncertaintyFloor) {
      uniquePush(reasons, 'silhouette-error-increased');
      verdict = 'regression';
    } else {
      uniquePush(reasons, loss < regressFloor ? 'below-noise-threshold' : 'within-boundary-uncertainty');
      verdict = 'neutral';
    }
  } else if (netPixels > 0) {
    const gainRatio = changedPixels > 0 ? gainedPixels / changedPixels : 0;
    if (candUniqueFgPixels < th.minCandidateVisiblePixels) {
      if (candTiePixels > 0) {
        uniquePush(reasons, 'candidate-tied-only');
      } else {
        uniquePush(reasons, 'candidate-hidden');
        if (isGroup && candUniqueFgPixels > 0) uniquePush(reasons, 'candidate-sliver-only');
      }
      verdict = 'neutral';
    } else if (hasHiddenRemovedMember) {
      uniquePush(reasons, 'candidate-member-hidden');
      verdict = 'neutral';
    } else if (netPixels < supportFloor) {
      uniquePush(reasons, 'below-noise-threshold');
      verdict = 'neutral';
    } else if (netPixels <= supportUncertaintyFloor) {
      uniquePush(reasons, 'within-boundary-uncertainty');
      verdict = 'neutral';
    } else if (gainRatio < th.minSupportGainRatio) {
      uniquePush(reasons, 'mixed-gain-and-loss');
      verdict = 'neutral';
    } else {
      uniquePush(reasons, 'silhouette-error-reduced');
      verdict = 'support';
    }
  } else {
    uniquePush(reasons, 'zero-net-change');
    verdict = 'neutral';
  }

  return {
    photoId: ctx.photoId,
    sha256: ctx.sha256,
    kind: ctx.kind,
    independenceGroup: ctx.independenceGroup,
    pose: { ...ctx.pose },
    beforeError,
    afterError,
    gainedPixels,
    lostPixels,
    netPixels,
    changedPixels,
    uncertaintyPixels,
    baseUniquePixels,
    baseTiePixels,
    candUniquePixels,
    candUniqueFgPixels,
    candTiePixels,
    clippedPixels: extraOffCanvas,
    targetOffCanvasPixels: candOff.targetOffPhoto,
    clipped: candidateClipped,
    degenerate: false,
    unattributed: unattributedGained > 0,
    verdict,
    reasons,
  };
}

function evaluateTrialOnView(ctx, candModel, catalog, partId, th) {
  return evaluateTargetOnView(ctx, candModel, catalog, { partId }, th);
}

export function summarizeComparison(trialId, scopeFields, viewRows, th, provenanceFailed) {
  const usableRows = [];
  let rawSupportViews = 0;
  let rawRegressViews = 0;
  let clippedViews = 0;
  let degenerateViews = 0;
  let unattributedViews = 0;

  for (const v of viewRows) {
    if (v.clipped) clippedViews += 1;
    if (v.degenerate) degenerateViews += 1;
    if (v.unattributed) unattributedViews += 1;
    if (v.verdict === 'support') rawSupportViews += 1;
    if (v.verdict === 'regression') rawRegressViews += 1;
    if (v.independenceGroup !== null) usableRows.push(v);
  }

  // Group by independenceGroup so duplicate SHA / near-coincident views never inflate votes or netPixels,
  // while NEVER dropping a regression inside any group.
  const groups = new Map();
  for (const v of usableRows) {
    if (!groups.has(v.independenceGroup)) groups.set(v.independenceGroup, []);
    groups.get(v.independenceGroup).push(v);
  }
  const groupIds = [...groups.keys()].sort((a, b) => a - b);

  let supportViews = 0;
  let regressViews = 0;
  let sumBefore = 0;
  let sumAfter = 0;
  let sumChanged = 0;
  let sumUncertainty = 0;

  for (const gid of groupIds) {
    const members = groups.get(gid);
    const regressMembers = members.filter((m) => m.verdict === 'regression');
    const supportMembers = members.filter((m) => m.verdict === 'support');
    const nonUnusableMembers = members.filter((m) => m.verdict !== 'unusable');

    if (regressMembers.length > 0) {
      regressViews += 1;
      // Pick worst regression deterministically (most negative netPixels, tie-break by input order)
      let worst = regressMembers[0];
      for (let i = 1; i < regressMembers.length; i++) {
        if (regressMembers[i].netPixels < worst.netPixels) worst = regressMembers[i];
      }
      sumBefore += worst.beforeError;
      sumAfter += worst.afterError;
      sumChanged += worst.changedPixels;
      sumUncertainty += worst.uncertaintyPixels;
    } else if (supportMembers.length > 0) {
      supportViews += 1;
      const pool = nonUnusableMembers.length ? nonUnusableMembers : supportMembers;
      let gb = 0, ga = 0, gc = 0, gu = 0;
      for (const m of pool) {
        gb += m.beforeError;
        ga += m.afterError;
        gc += m.changedPixels;
        gu += m.uncertaintyPixels;
      }
      const bMean = round2(gb / pool.length);
      const aMean = round2(ga / pool.length);
      sumBefore += bMean;
      sumAfter += aMean;
      sumChanged += round2(gc / pool.length);
      sumUncertainty += round2(gu / pool.length);
    } else if (nonUnusableMembers.length > 0) {
      let gb = 0, ga = 0, gc = 0, gu = 0;
      for (const m of nonUnusableMembers) {
        gb += m.beforeError;
        ga += m.afterError;
        gc += m.changedPixels;
        gu += m.uncertaintyPixels;
      }
      sumBefore += round2(gb / nonUnusableMembers.length);
      sumAfter += round2(ga / nonUnusableMembers.length);
      sumChanged += round2(gc / nonUnusableMembers.length);
      sumUncertainty += round2(gu / nonUnusableMembers.length);
    } else if (members.length > 0) {
      // All members in group were candidate-clipped / unusable: preserve full-support loss
      let worst = members[0];
      for (let i = 1; i < members.length; i++) {
        if (members[i].netPixels < worst.netPixels) worst = members[i];
      }
      sumBefore += worst.beforeError;
      sumAfter += worst.afterError;
      sumChanged += worst.changedPixels;
      sumUncertainty += worst.uncertaintyPixels;
    }
  }

  const beforeError = round2(sumBefore);
  const afterError = round2(sumAfter);
  const netPixels = round2(beforeError - afterError);
  const changedPixels = round2(sumChanged);
  const uncertaintyPixels = round2(sumUncertainty);

  const reasons = [];
  let verdict = 'inconclusive';

  if (provenanceFailed) {
    uniquePush(reasons, 'provenance-check-failed');
    verdict = 'inconclusive';
  } else if (regressViews > 0) {
    uniquePush(reasons, 'view-regression');
    if (clippedViews > 0) uniquePush(reasons, 'clipped-evidence');
    verdict = 'regressed';
  } else if (clippedViews > 0 || degenerateViews > 0 || unattributedViews > 0) {
    if (clippedViews > 0) uniquePush(reasons, 'clipped-evidence');
    if (degenerateViews > 0) uniquePush(reasons, 'degenerate-evidence');
    if (unattributedViews > 0) uniquePush(reasons, 'unattributed-silhouette-change');
    verdict = 'inconclusive';
  } else if (supportViews >= th.minIndependentSupportViews && netPixels > 0) {
    uniquePush(reasons, 'multi-view-geometric-gain');
    verdict = 'improved';
  } else {
    if (groupIds.length < th.minIndependentSupportViews) {
      uniquePush(reasons, groupIds.length === 0 ? 'no-usable-views' : 'insufficient-independent-views');
      if (rawSupportViews >= th.minIndependentSupportViews && supportViews < th.minIndependentSupportViews) {
        uniquePush(reasons, 'duplicate-or-coincident-views-collapsed');
      }
    } else if (supportViews > 0) {
      uniquePush(reasons, 'insufficient-independent-support');
      if (rawSupportViews >= th.minIndependentSupportViews) {
        uniquePush(reasons, 'duplicate-or-coincident-views-collapsed');
      }
    }

    if (usableRows.length > 0 && usableRows.every((v) => v.changedPixels === 0)) {
      if (usableRows.every((v) => v.reasons.includes('part-occluded') || v.reasons.includes('tied-only-evidence'))) {
        uniquePush(reasons, 'occluded-or-tied-only');
      } else {
        uniquePush(reasons, 'identical-projection');
      }
    } else {
      for (const v of usableRows) {
        for (const r of v.reasons) {
          if (
            r === 'candidate-hidden'
            || r === 'candidate-sliver-only'
            || r === 'candidate-member-hidden'
            || r === 'candidate-tied-only'
            || r === 'within-boundary-uncertainty'
            || r === 'below-noise-threshold'
            || r === 'mixed-gain-and-loss'
          ) {
            uniquePush(reasons, r);
          }
        }
      }
    }
    if (!reasons.length) uniquePush(reasons, 'no-significant-gain');
    verdict = 'inconclusive';
  }

  // Strip internal scratch booleans (`degenerate`, `unattributed`) from public view summaries
  const cleanViews = viewRows.map((v) => ({
    photoId: v.photoId,
    sha256: v.sha256,
    kind: v.kind,
    independenceGroup: v.independenceGroup,
    pose: v.pose,
    beforeError: v.beforeError,
    afterError: v.afterError,
    gainedPixels: v.gainedPixels,
    lostPixels: v.lostPixels,
    netPixels: v.netPixels,
    changedPixels: v.changedPixels,
    uncertaintyPixels: v.uncertaintyPixels,
    baseUniquePixels: v.baseUniquePixels,
    baseTiePixels: v.baseTiePixels,
    candUniquePixels: v.candUniquePixels,
    candUniqueFgPixels: v.candUniqueFgPixels,
    candTiePixels: v.candTiePixels,
    clippedPixels: v.clippedPixels,
    targetOffCanvasPixels: v.targetOffCanvasPixels,
    clipped: v.clipped,
    verdict: v.verdict,
    reasons: v.reasons,
  }));

  const targetMeta = typeof scopeFields === 'string'
    ? { partId: scopeFields }
    : scopeFields;

  return {
    trialId,
    ...targetMeta,
    verdict,
    supportViews,
    regressViews,
    rawSupportViews,
    rawRegressViews,
    independentViews: groupIds.length,
    usableViews: usableRows.length,
    unusableViews: viewRows.length - usableRows.length,
    clippedViews,
    beforeError,
    afterError,
    netPixels,
    changedPixels,
    uncertaintyPixels,
    identityAccepted: false,
    reasons,
    views: cleanViews,
  };
}

export function makeFailedComparison(trialId, scopeFields, reasonCode) {
  const targetMeta = typeof scopeFields === 'string'
    ? { partId: scopeFields }
    : scopeFields;
  return {
    trialId,
    ...targetMeta,
    verdict: 'inconclusive',
    supportViews: 0,
    regressViews: 0,
    rawSupportViews: 0,
    rawRegressViews: 0,
    independentViews: 0,
    usableViews: 0,
    unusableViews: 0,
    clippedViews: 0,
    beforeError: 0,
    afterError: 0,
    netPixels: 0,
    changedPixels: 0,
    uncertaintyPixels: 0,
    identityAccepted: false,
    reasons: [reasonCode],
    views: [],
  };
}

/* ───────────────────────── Public entry point ───────────────────────── */

/**
 * Compare feasible single-instance correction trials against the original baseline
 * model across registered photo views under identical immutable baseline cameras.
 *
 * @param {object} model baseline `.brick.json` model (read-only)
 * @param {object} catalog parts catalog `{ parts }` or raw parts map (read-only)
 * @param {Array<{ frame: object, registration: object }>} contexts Phase 35 raw registered view contexts (read-only)
 * @param {Array<object>} trials feasible single-instance trials from Stage A (read-only)
 * @param {object} [opts] optional threshold overrides (read-only)
 * @returns {{ ok:boolean, format:string, version:string, errors:Array, warnings:Array, stats:object, comparisons:Array, limitations:string[] }}
 */
export function compareCorrectionEvidence(model, catalog, contexts, trials, opts = {}) {
  const sink = createIssueSink();

  if (opts !== undefined && opts !== null && !isPlainObject(opts)) {
    sink.error('invalid-options', 'opts 必须是对象');
  }
  const th = {
    ...CORRECTION_EVIDENCE_THRESHOLDS,
    ...(isPlainObject(opts?.thresholds) ? opts.thresholds : {}),
  };

  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) {
    sink.error('invalid-catalog', 'catalog 缺少可用的 parts 表');
  }
  const modelInfo = validateModel(model, catalogMap, sink);

  if (!Array.isArray(trials)) {
    sink.error('invalid-trials', 'trials 必须是数组');
  } else if (trials.length > th.maxTrials) {
    sink.error('trial-budget-exceeded', `trials 数量超出上限 ${th.maxTrials}（收到 ${trials.length}）`);
  }

  const baseStats = (extra = {}) => ({
    contexts: Array.isArray(contexts) ? contexts.length : 0,
    usableViews: 0,
    unusableViews: 0,
    independentViewGroups: 0,
    duplicateShaViews: 0,
    trialsEvaluated: 0,
    improved: 0,
    regressed: 0,
    inconclusive: 0,
    thresholds: { ...th },
    ...extra,
  });

  if (sink.errors.length > 0) {
    return {
      format: CORRECTION_EVIDENCE_FORMAT,
      version: CORRECTION_EVIDENCE_VERSION,
      ok: false,
      errors: sink.errors,
      warnings: sink.warnings,
      stats: baseStats(),
      comparisons: [],
      limitations: [...CORRECTION_EVIDENCE_LIMITATIONS],
    };
  }

  const ctxResult = prepareContexts(model, catalog, catalogMap, contexts, th, sink);
  const provenanceFailed = sink.errors.length > 0;
  const preparedContexts = ctxResult.prepared;
  const usableCount = preparedContexts.filter((c) => c.usable).length;

  if (!provenanceFailed && usableCount === 0) {
    sink.warn('no-usable-views', '没有可用于几何残差对比的已配准视角');
  } else if (!provenanceFailed && ctxResult.independentViewGroups < th.minIndependentSupportViews) {
    sink.warn('insufficient-independent-views', `独立有效视角仅 ${ctxResult.independentViewGroups} 个，不足 ${th.minIndependentSupportViews} 个，无法建立多视角改进结论`);
  }

  const comparisons = [];
  const seenTrialIds = new Set();
  let improved = 0;
  let regressed = 0;
  let inconclusive = 0;

  for (let i = 0; i < trials.length; i++) {
    const t = trials[i];
    const parsed = validateAndBuildCandidate(t, i, model, modelInfo, catalogMap, seenTrialIds, sink);
    if (!parsed.valid) {
      const comp = makeFailedComparison(parsed.trialId, parsed.partId, parsed.errorCode);
      comparisons.push(comp);
      inconclusive += 1;
      continue;
    }

    const viewRows = [];
    for (const ctx of preparedContexts) {
      viewRows.push(evaluateTrialOnView(ctx, parsed.candModel, catalog, parsed.partId, th));
    }
    const comp = summarizeComparison(parsed.trialId, parsed.partId, viewRows, th, provenanceFailed);
    comparisons.push(comp);
    if (comp.verdict === 'improved') improved += 1;
    else if (comp.verdict === 'regressed') regressed += 1;
    else inconclusive += 1;
  }

  return {
    format: CORRECTION_EVIDENCE_FORMAT,
    version: CORRECTION_EVIDENCE_VERSION,
    ok: sink.errors.length === 0,
    errors: sink.errors,
    warnings: sink.warnings,
    stats: baseStats({
      contexts: preparedContexts.length,
      usableViews: usableCount,
      unusableViews: preparedContexts.length - usableCount,
      independentViewGroups: ctxResult.independentViewGroups ?? 0,
      duplicateShaViews: ctxResult.duplicateShaViews ?? 0,
      trialsEvaluated: comparisons.length,
      improved,
      regressed,
      inconclusive,
    }),
    comparisons,
    limitations: [...CORRECTION_EVIDENCE_LIMITATIONS],
  };
}
