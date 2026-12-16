/**
 * @fileoverview Phase 34 离线局部细节照片自动分析（detail-scan）。
 *
 * 只处理 photoSet 中 kind=detail/module/interior 的条目：
 *   - detail：自动定位单件前景（alpha / 局部白底对比 + 连通域），对可疑图保守弃权，
 *     给出归一化矩形、纯前景颜色候选与基于真实目录描述的排序假设（含当前模型已关联候选与同分并列）；
 *   - module / interior：仅作为上下文行返回，绝不做整图单件判定。
 *
 * 原始字节只在 local-photo-files.js 的路径防逃逸 + SHA-256 字节校验成功后才解码；
 * 不联网、不读取 caption / 零件状态 / 模型预期颜色作为视觉证据，输出中不含像素或文件路径。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  LOCAL_PHOTO_KINDS,
  LOCAL_PHOTO_INTEGRITY_STATES,
  verifyLocalPhotoFiles,
} from '../local-photo-files.js';
import { getDefaultMergedCatalog, identifyPart } from '../identify-part.js';
import { matchLdrawColors, srgbToLab } from '../sample-color.js';

export const DETAIL_SCAN_VERSION = 'detail-scan/1';

const LOCAL_KIND_SET = new Set(LOCAL_PHOTO_KINDS);
const HEX64 = /^[0-9a-f]{64}$/i;
const MAX_WORK_SIDE = 320;
const BORDER_FRAC = 0.035;
const TILE_GRID = 8;
const MIN_COMPONENT_FRAC = 0.0018;
const TIE_EPS = 1e-4;

const ISSUE_TEXT = Object.freeze({
  'duplicate-photo-id': 'duplicate photo id: analysis skipped to avoid evidence ambiguity',
  'invalid-photo-id': 'photo id is missing or invalid',
  'invalid-photo-set': 'photoSet.photos is not an array',
  'invalid-dir': 'photo directory is missing or not a directory',
  'local-photo-path-escape': 'photo path escaped the configured directory',
  'local-photo-missing': 'photo file is missing or unreadable',
  'local-photo-missing-file': 'photo file field is missing or invalid',
  'local-photo-invalid-sha256': 'declared sha256 is malformed',
  'local-photo-missing-sha256': 'declared sha256 is missing; bytes cannot be verified',
  'local-photo-hash-mismatch': 'photo bytes do not match the declared sha256',
  'detail-bytes-hash-mismatch': 're-read photo bytes do not match the declared sha256',
  'detail-read-failed': 'verified photo bytes could not be re-read',
  'detail-decode-failed': 'photo bytes could not be decoded offline',
  'detail-identify-failed': 'catalog descriptor matching failed for the isolated foreground',
  'no-local-dir': 'no --dir supplied; local detail photos were not decoded',
  'invalid-model-parts': 'model.parts is not an array; linked candidates were not derived',
});

function round(value, digits = 5) {
  if (!Number.isFinite(value)) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function issue(code, photoId = null) {
  const msg = ISSUE_TEXT[code] || 'photo verification or analysis failed';
  return photoId ? { code, msg, photoId } : { code, msg };
}

function reason(code) {
  return String(code);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function insideDir(rootAbs, rootReal, targetAbs, targetReal) {
  const relAbs = path.relative(rootAbs, targetAbs);
  const relReal = path.relative(rootReal, targetReal);
  const ok = (rel) => rel !== '' && rel !== '..'
    && !rel.startsWith('..' + path.sep) && !rel.startsWith('../') && !rel.startsWith('..\\')
    && !path.isAbsolute(rel);
  return ok(relAbs) && ok(relReal);
}

function declaredShaOf(photo) {
  const raw = photo?.sha256;
  if (typeof raw !== 'string' || !HEX64.test(raw.trim())) return null;
  return raw.trim().toLowerCase();
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Build the catalog actually used for matching: supplied parts + optional model-specific parts. */
function resolveCatalog(catalog, model) {
  let parts = null;
  if (isPlainObject(catalog?.parts)) {
    parts = { ...catalog.parts };
  } else if (isPlainObject(catalog?.curated) || isPlainObject(catalog?.ext)) {
    parts = {
      ...(isPlainObject(catalog.ext) ? catalog.ext : {}),
      ...(isPlainObject(catalog.curated) ? catalog.curated : {}),
    };
  } else {
    parts = { ...(getDefaultMergedCatalog()?.parts || {}) };
  }

  // Model-specific parts may travel beside the main catalog; merge without mutating inputs.
  const extras = [
    catalog?.modelParts,
    catalog?.customParts,
    model?.catalog?.parts,
    model?.partsCatalog?.parts,
    model?.customParts,
  ];
  for (const extra of extras) {
    if (!isPlainObject(extra)) continue;
    for (const [id, def] of Object.entries(extra)) {
      if (isPlainObject(def)) parts[id] = def;
    }
  }

  const colors = isPlainObject(catalog?.colors)
    ? catalog.colors
    : (isPlainObject(catalog?.colorsJson?.colors) ? catalog.colorsJson.colors : null);
  return { parts: { ...parts }, colors };
}

function collectLinkedCodes(model, photoId) {
  const out = new Set();
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  for (const part of parts) {
    const evidence = Array.isArray(part?.evidence) ? part.evidence : [];
    let linked = false;
    for (const ev of evidence) {
      const id = typeof ev === 'string' ? ev : (ev?.photoId || ev?.id || ev?.photo);
      if (id === photoId) { linked = true; break; }
    }
    if (linked && part?.part != null) out.add(String(part.part));
  }
  return out;
}

/** Re-read bytes only after verifyLocalPhotoFiles has passed path + hash checks. */
function readVerifiedBytes(rootAbs, rootReal, photo, row, expectedSha) {
  if (!row?.verified || !expectedSha || typeof photo?.file !== 'string') {
    return { ok: false, code: 'detail-read-failed' };
  }
  let targetAbs;
  try {
    targetAbs = path.resolve(rootAbs, photo.file);
  } catch {
    return { ok: false, code: 'detail-read-failed' };
  }
  let targetReal;
  try {
    targetReal = fs.realpathSync(targetAbs);
  } catch {
    return { ok: false, code: 'detail-read-failed' };
  }
  if (!insideDir(rootAbs, rootReal, targetAbs, targetReal)) {
    return { ok: false, code: 'detail-read-failed' };
  }
  let bytes;
  try {
    bytes = fs.readFileSync(targetReal);
  } catch {
    return { ok: false, code: 'detail-read-failed' };
  }
  const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== expectedSha) {
    return { ok: false, code: 'detail-bytes-hash-mismatch' };
  }
  return { ok: true, bytes, sha256: actualSha };
}

async function decodeDownsampled(bytes) {
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const img = await loadImage(bytes);
  const iw = img.width | 0;
  const ih = img.height | 0;
  if (!(iw > 0 && ih > 0)) throw new Error('empty image');
  const scale = Math.min(1, MAX_WORK_SIDE / Math.max(iw, ih));
  const w = Math.max(8, Math.round(iw * scale));
  const h = Math.max(8, Math.round(ih * scale));
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(img, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  return { rgba: new Uint8Array(data), w, h, origW: iw, origH: ih };
}

function computeLab(rgba, w, h) {
  const lab = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    const [L, a, b] = srgbToLab(rgba[p], rgba[p + 1], rgba[p + 2]);
    lab[i * 3] = L;
    lab[i * 3 + 1] = a;
    lab[i * 3 + 2] = b;
  }
  return lab;
}

/** Border alpha tells us this is a cutout PNG; opaque pixels are the object. */
function alphaForeground(rgba, w, h) {
  const n = w * h;
  let opaque = 0;
  let transparent = 0;
  let borderOpaque = 0;
  let borderTotal = 0;
  const bt = Math.max(2, Math.round(Math.min(w, h) * BORDER_FRAC));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const isOpaque = rgba[i * 4 + 3] >= 128;
      if (isOpaque) opaque++; else transparent++;
      if (x < bt || x >= w - bt || y < bt || y >= h - bt) {
        borderTotal++;
        if (isOpaque) borderOpaque++;
      }
    }
  }
  if (transparent < n * 0.05 || opaque < n * 0.005) return null;
  if (borderOpaque > borderTotal * 0.02) return null;
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) mask[i] = rgba[i * 4 + 3] >= 128 ? 1 : 0;
  return mask;
}

function deltaETo(lab, i, base, off) {
  const dL = lab[i * 3] - base[off];
  const da = lab[i * 3 + 1] - base[off + 1];
  const db = lab[i * 3 + 2] - base[off + 2];
  return { dL, da, db, de: Math.hypot(dL, da, db) };
}

/** Robust, locally interpolated background model from the image border / background-like tiles. */
function estimateBackground(lab, rgba, w, h) {
  const n = w * h;
  const bt = Math.max(2, Math.round(Math.min(w, h) * BORDER_FRAC));
  const borderIdx = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x < bt || x >= w - bt || y < bt || y >= h - bt) borderIdx.push(y * w + x);
    }
  }
  if (borderIdx.length < 16) return null;

  const bL = borderIdx.map((i) => lab[i * 3]);
  const bA = borderIdx.map((i) => lab[i * 3 + 1]);
  const bB = borderIdx.map((i) => lab[i * 3 + 2]);
  const global = [median(bL), median(bA), median(bB)];
  const mad = Math.max(
    median(bL.map((v) => Math.abs(v - global[0]))),
    median(bA.map((v) => Math.abs(v - global[1]))),
    median(bB.map((v) => Math.abs(v - global[2]))),
  );
  const spread = 1.4826 * mad;
  const globalTight = Math.max(10, 2.6 * spread);

  // Tile medians using only pixels that look like the global background. Uneven paper and
  // soft shadows are handled here instead of by a single global threshold.
  const gx = Math.min(TILE_GRID, w);
  const gy = Math.min(TILE_GRID, h);
  const tileBase = new Float32Array(gx * gy * 3);
  const tileCount = new Uint16Array(gx * gy);
  const looseT = Math.max(globalTight * 2.2, 22);
  for (let ty = 0; ty < gy; ty++) {
    for (let tx = 0; tx < gx; tx++) {
      const x0 = Math.floor(tx * w / gx);
      const x1 = Math.max(x0 + 1, Math.floor((tx + 1) * w / gx));
      const y0 = Math.floor(ty * h / gy);
      const y1 = Math.max(y0 + 1, Math.floor((ty + 1) * h / gy));
      const ls = [], as = [], bs = [];
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = y * w + x;
          if (rgba[i * 4 + 3] < 128) continue;
          const d = deltaETo(lab, i, global, 0);
          if (d.de > looseT) continue;
          if (d.dL < -looseT * 0.7 && Math.hypot(d.da, d.db) < 6) continue; // shadow-like
          ls.push(lab[i * 3]); as.push(lab[i * 3 + 1]); bs.push(lab[i * 3 + 2]);
        }
      }
      const t = ty * gx + tx;
      if (ls.length >= 6) {
        tileBase[t * 3] = median(ls);
        tileBase[t * 3 + 1] = median(as);
        tileBase[t * 3 + 2] = median(bs);
        tileCount[t] = Math.min(65535, ls.length);
      } else {
        tileBase[t * 3] = global[0];
        tileBase[t * 3 + 1] = global[1];
        tileBase[t * 3 + 2] = global[2];
      }
    }
  }

  // Bilinear interpolation over tile centers.
  const bg = new Float32Array(n * 3);
  for (let y = 0; y < h; y++) {
    const fy = (y + 0.5) * gy / h - 0.5;
    const ty0 = Math.max(0, Math.min(gy - 1, Math.floor(fy)));
    const ty1 = Math.max(0, Math.min(gy - 1, ty0 + 1));
    const wy = Math.max(0, Math.min(1, fy - ty0));
    for (let x = 0; x < w; x++) {
      const fx = (x + 0.5) * gx / w - 0.5;
      const tx0 = Math.max(0, Math.min(gx - 1, Math.floor(fx)));
      const tx1 = Math.max(0, Math.min(gx - 1, tx0 + 1));
      const wx = Math.max(0, Math.min(1, fx - tx0));
      const i = y * w + x;
      for (let c = 0; c < 3; c++) {
        const v00 = tileBase[(ty0 * gx + tx0) * 3 + c];
        const v10 = tileBase[(ty0 * gx + tx1) * 3 + c];
        const v01 = tileBase[(ty1 * gx + tx0) * 3 + c];
        const v11 = tileBase[(ty1 * gx + tx1) * 3 + c];
        bg[i * 3 + c] = (v00 * (1 - wx) + v10 * wx) * (1 - wy) + (v01 * (1 - wx) + v11 * wx) * wy;
      }
    }
  }
  return { bg, spread, threshold: Math.max(10, globalTight) };
}

function colorForegroundMask(lab, rgba, w, h, bgModel) {
  const n = w * h;
  const mask = new Uint8Array(n);
  const T = bgModel.threshold;
  const chromaGate = Math.max(5, T * 0.5);
  const lumGate = Math.max(20, bgModel.spread * 2.2);
  // A soft cast shadow mostly lowers L without changing chroma; it must not be mistaken
  // for a dark part. Require a substantially larger L drop for neutral-dark pixels.
  const shadowGate = Math.max(30, bgModel.spread * 3);
  for (let i = 0; i < n; i++) {
    if (rgba[i * 4 + 3] < 128) continue;
    const d = deltaETo(lab, i, bgModel.bg, i * 3);
    const chroma = Math.hypot(d.da, d.db);
    if (d.de <= T) continue;
    const neutralDark = d.dL < 0 && chroma < 6;
    const strongL = d.dL < -lumGate || d.dL > lumGate;
    if (!neutralDark ? (chroma > chromaGate || strongL) : d.dL < -shadowGate) mask[i] = 1;
  }
  return mask;
}

/** Drop single-pixel speckles before connected components. */
function cleanMask(mask, w, h) {
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      let neighbors = 0;
      if (x > 0 && mask[i - 1]) neighbors++;
      if (x + 1 < w && mask[i + 1]) neighbors++;
      if (y > 0 && mask[i - w]) neighbors++;
      if (y + 1 < h && mask[i + w]) neighbors++;
      out[i] = neighbors >= 1 ? 1 : 0;
    }
  }
  return out;
}

function connectedComponents(mask, w, h) {
  const n = w * h;
  const label = new Int32Array(n).fill(-1);
  const comps = [];
  const queue = new Int32Array(n);
  for (let seed = 0; seed < n; seed++) {
    if (!mask[seed] || label[seed] !== -1) continue;
    const id = comps.length;
    let head = 0, tail = 0;
    queue[tail++] = seed;
    label[seed] = id;
    let size = 0;
    let minX = w, minY = h, maxX = -1, maxY = -1;
    let borderHits = 0;
    while (head < tail) {
      const i = queue[head++];
      const x = i % w;
      const y = (i - x) / w;
      size++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) borderHits++;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          const ni = ny * w + nx;
          if (!mask[ni] || label[ni] !== -1) continue;
          label[ni] = id;
          queue[tail++] = ni;
        }
      }
    }
    comps.push({ id, size, minX, minY, maxX, maxY, borderHits });
  }
  return { label, comps };
}

function erodedComponentMask(label, compId, w, h) {
  const n = w * h;
  const core = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (label[i] !== compId) continue;
      if (x === 0 || x === w - 1 || y === 0 || y === h - 1) continue;
      if (label[i - 1] === compId && label[i + 1] === compId
        && label[i - w] === compId && label[i + w] === compId) core[i] = 1;
    }
  }
  return core;
}

function colorCandidates(rgba, core, w, h, colors, limit = 3) {
  const rs = [], gs = [], bs = [];
  for (let i = 0; i < w * h; i++) {
    if (!core[i]) continue;
    const p = i * 4;
    rs.push(rgba[p]); gs.push(rgba[p + 1]); bs.push(rgba[p + 2]);
  }
  if (!rs.length) return [];
  const rgb = [median(rs), median(gs), median(bs)];
  const matches = matchLdrawColors(rgb, { colors: colors || undefined, topK: limit });
  return matches.map((m) => ({ color: m.color, deltaE: round(m.deltaE, 2) }));
}

/**
 * Find one isolated foreground component. Returns null (with a reason) whenever the evidence is
 * weak: no object, several comparable objects, edge clipping, or an unstable background.
 */
function findForeground(rgba, w, h) {
  const lab = computeLab(rgba, w, h);
  const alphaMask = alphaForeground(rgba, w, h);
  let mask = alphaMask;
  let method = 'alpha';
  if (!mask) {
    const bg = estimateBackground(lab, rgba, w, h);
    if (!bg) return { ok: false, reason: 'no-background-samples' };
    if (bg.spread > 18 && bg.threshold > 26) return { ok: false, reason: 'unreliable-background' };
    mask = colorForegroundMask(lab, rgba, w, h, bg);
    method = 'lab-local-border';
  }

  mask = cleanMask(mask, w, h);
  const { label, comps } = connectedComponents(mask, w, h);
  const n = w * h;
  const minComponent = Math.max(20, Math.round(n * MIN_COMPONENT_FRAC));
  const significant = comps.filter((c) => c.size >= minComponent).sort((a, b) => b.size - a.size);
  if (!significant.length) return { ok: false, reason: 'no-informative-foreground' };
  if (significant.length > 1 && significant[1].size >= significant[0].size * 0.2) {
    return { ok: false, reason: 'multiple-components' };
  }
  const comp = significant[0];
  const bboxW = comp.maxX - comp.minX + 1;
  const bboxH = comp.maxY - comp.minY + 1;
  const fill = comp.size / (bboxW * bboxH);
  const fraction = comp.size / n;
  if (fill < 0.16) return { ok: false, reason: 'scattered-foreground' };
  if (fraction < 0.004) return { ok: false, reason: 'foreground-too-small' };
  if (fraction > 0.58) return { ok: false, reason: 'foreground-too-large' };
  if (comp.borderHits > Math.max(3, comp.size * 0.004)) return { ok: false, reason: 'clipped-at-image-border' };

  const rectNorm = [
    round(comp.minX / w), round(comp.minY / h), round(bboxW / w), round(bboxH / h),
  ];
  const core = erodedComponentMask(label, comp.id, w, h);
  const colorMask = core.reduce((a, v) => a + v, 0) >= Math.max(12, comp.size * 0.08)
    ? core
    : (() => {
      const full = new Uint8Array(n);
      for (let i = 0; i < n; i++) if (label[i] === comp.id) full[i] = 1;
      return full;
    })();

  return {
    ok: true,
    method,
    rectNorm,
    comp,
    label,
    fill,
    fraction,
    mask: colorMask,
    reasons: [
      `foreground-method=${method}`,
      `components=${significant.length}`,
      `fill=${round(fill, 3)}`,
      `frame-coverage=${round(fraction, 3)}`,
    ],
  };
}

/**
 * Rank full-catalog hypotheses without letting model linkage become a visual vote.
 *
 * The image-only set is chosen twice over the full score list: topK entries plus every entry tied
 * with the best score. Only that set can have comparisonOnly=false. Model-linked codes outside it
 * are appended strictly for comparison. `rank` is the competition rank in the full catalog list
 * (1-based; equal scores share the rank of the first tied position, so ties never shift ranks).
 */
function rankCandidates(allScores, linkedCodes, topK) {
  const sorted = [...allScores].sort((a, b) => b.score - a.score || String(a.part).localeCompare(String(b.part)));
  const best = sorted[0]?.score ?? 0;
  const rankByPart = new Map();
  for (let i = 0; i < sorted.length; i++) {
    const part = String(sorted[i].part);
    if (!rankByPart.has(part)) {
      let rank = 1;
      for (let j = 0; j < i; j++) {
        if (sorted[j].score > sorted[i].score + TIE_EPS) rank++;
      }
      rankByPart.set(part, rank);
    }
  }
  const visual = new Set(sorted.slice(0, topK).map((s) => String(s.part)));
  let topTieCount = 0;
  for (const s of sorted) {
    if (Math.abs(s.score - best) <= TIE_EPS) {
      visual.add(String(s.part));
      topTieCount++;
    }
  }
  const byPart = new Map(sorted.map((s) => [String(s.part), s]));
  const chosen = new Set(visual);
  for (const code of linkedCodes) {
    if (byPart.has(code)) chosen.add(code);
  }
  const candidates = [...chosen].map((part) => byPart.get(part))
    .sort((a, b) => b.score - a.score || String(a.part).localeCompare(String(b.part)))
    .map((s) => ({
      part: String(s.part),
      score: round(s.score, 4),
      comparisonOnly: !visual.has(String(s.part)),
      rank: rankByPart.get(String(s.part)),
    }));
  return { candidates, topTieCount };
}

function linkedReason(linkedCodes, candidates) {
  if (!linkedCodes.size) return null;
  const present = candidates.filter((c) => linkedCodes.has(c.part));
  if (!present.length) return 'linked-model-candidates-not-in-catalog';
  return `linked-model-candidates=${present.map((c) => c.part).join('|')}`;
}

/**
 * Offline local detail / module / interior photo scan.
 *
 * @param {object} model brick model (parts used only for linked-candidate comparison)
 * @param {object} photoSet photo manifest; only local detail/module/interior kinds are scanned
 * @param {object} catalog merged catalog ({parts[,colors,curated,ext]})
 * @param {{dir?: string|null, topK?: number}} [opts]
 * @returns {Promise<{ok:boolean,errors:Array,warnings:Array,stats:object,photos:Array}>}
 */
export async function scanDetailPhotos(model, photoSet, catalog, { dir = null, topK = 5 } = {}) {
  const errors = [];
  const warnings = [];
  const rows = [];
  const k = Math.max(1, Math.min(100, Math.floor(Number.isFinite(topK) ? topK : 5)));

  if (!Array.isArray(photoSet?.photos)) {
    errors.push(issue('invalid-photo-set'));
    return {
      ok: false, errors, warnings,
      stats: { localPhotos: 0, detail: 0, module: 0, interior: 0, decoded: 0, isolated: 0, ambiguous: 0, context: 0, skipped: 0, errors: errors.length, warnings: warnings.length },
      photos: rows,
    };
  }

  const localPhotos = photoSet.photos.filter((p) => isPlainObject(p) && LOCAL_KIND_SET.has(String(p.kind || '').trim()));
  const idCount = new Map();
  for (const p of localPhotos) {
    const id = typeof p.id === 'string' && p.id.trim() ? p.id : null;
    if (!id) {
      errors.push(issue('invalid-photo-id'));
      continue;
    }
    idCount.set(id, (idCount.get(id) || 0) + 1);
  }
  const duplicateIds = new Set([...idCount.entries()].filter(([, c]) => c > 1).map(([id]) => id));
  for (const id of duplicateIds) errors.push(issue('duplicate-photo-id', id));
  if (!Array.isArray(model?.parts)) warnings.push(issue('invalid-model-parts'));

  let verification = null;
  let rootAbs = null;
  let rootReal = null;
  if (typeof dir === 'string' && dir.trim()) {
    try {
      rootAbs = path.resolve(dir);
      if (!fs.existsSync(rootAbs) || !fs.statSync(rootAbs).isDirectory()) throw new Error('not-a-directory');
      rootReal = fs.realpathSync(rootAbs);
      verification = verifyLocalPhotoFiles(photoSet, { dir: rootAbs });
      for (const e of verification.errors) {
        const code = ISSUE_TEXT[e?.code] ? e.code : 'local-photo-missing';
        errors.push(issue(code, e?.photoId || null));
      }
      for (const w of verification.warnings) {
        const code = ISSUE_TEXT[w?.code] ? w.code : 'local-photo-missing-sha256';
        warnings.push(issue(code, w?.photoId || null));
      }
    } catch {
      errors.push(issue('invalid-dir'));
      verification = null;
    }
  } else {
    warnings.push(issue('no-local-dir'));
  }

  const cat = resolveCatalog(catalog, model);
  const stats = {
    localPhotos: localPhotos.length,
    detail: 0, module: 0, interior: 0,
    decoded: 0, isolated: 0, ambiguous: 0, context: 0, skipped: 0,
    errors: 0, warnings: 0,
  };

  for (const photo of localPhotos) {
    const kind = String(photo.kind || '').trim();
    const id = typeof photo.id === 'string' && photo.id.trim() ? photo.id : null;
    const row = {
      photoId: id,
      kind,
      status: kind === 'detail' ? 'ambiguous' : 'context',
      rectNorm: null,
      sha256: null,
      colorCandidates: [],
      candidates: [],
      topTieCount: 0,
      reasons: [],
      identityAccepted: false,
    };
    rows.push(row);
    stats[kind] = (stats[kind] || 0) + 1;

    if (kind !== 'detail') {
      row.reasons.push(reason('context-only'));
      stats.context++;
      continue;
    }
    stats.ambiguous++;

    if (!id || duplicateIds.has(id)) {
      row.reasons.push(reason(id ? 'duplicate-photo-id' : 'invalid-photo-id'));
      stats.skipped++;
      continue;
    }
    if (!verification) {
      row.reasons.push(reason('unverified-photo'));
      stats.skipped++;
      continue;
    }
    const vrow = verification.byId?.get(id);
    if (!vrow || vrow.status !== LOCAL_PHOTO_INTEGRITY_STATES.VERIFIED) {
      row.reasons.push(reason(`integrity-${String(vrow?.status || 'unverified').toLowerCase()}`));
      stats.skipped++;
      continue;
    }

    const expectedSha = declaredShaOf(photo);
    if (!expectedSha) {
      row.reasons.push(reason('sha256-unverifiable'));
      stats.skipped++;
      continue;
    }
    const readResult = readVerifiedBytes(rootAbs, rootReal, photo, vrow, expectedSha);
    if (!readResult.ok) {
      errors.push(issue(readResult.code, id));
      row.reasons.push(reason('bytes-verification-failed'));
      stats.skipped++;
      continue;
    }
    const bytes = readResult.bytes;

    let decoded;
    try {
      decoded = await decodeDownsampled(bytes);
      stats.decoded++;
      // Only bytes that passed path containment, declared SHA and re-read SHA checks reach here.
      row.sha256 = readResult.sha256;
    } catch {
      errors.push(issue('detail-decode-failed', id));
      row.reasons.push(reason('decode-failed'));
      stats.skipped++;
      continue;
    }

    const fg = findForeground(decoded.rgba, decoded.w, decoded.h);
    if (!fg.ok) {
      row.reasons.push(reason(`abstain-${fg.reason}`));
      stats.skipped++;
      continue;
    }
    row.rectNorm = fg.rectNorm;
    row.reasons.push(...fg.reasons);
    row.colorCandidates = colorCandidates(decoded.rgba, fg.mask, decoded.w, decoded.h, cat.colors);

    const linkedCodes = collectLinkedCodes(model, id);
    // identifyPart's internal color sampler respects alpha, not the geometry mask; zero out
    // every pixel outside the isolated component so only real foreground pixels are measured.
    const maskedRgba = new Uint8Array(decoded.rgba);
    for (let i = 0; i < decoded.w * decoded.h; i++) {
      if (!fg.mask[i]) maskedRgba[i * 4 + 3] = 0;
    }
    try {
      const result = await identifyPart({
        mask: fg.mask,
        rgba: maskedRgba,
        w: decoded.w,
        h: decoded.h,
        catalog: { parts: cat.parts, colors: cat.colors },
        topK: Number.POSITIVE_INFINITY,
        view: 'auto',
        allowRemote: false,
      });
      const allScores = Array.isArray(result?.topMatches) ? result.topMatches : [];
      if (!result?.ok || !allScores.length) {
        row.reasons.push(reason('no-catalog-hypothesis'));
      } else {
        const ranked = rankCandidates(allScores, linkedCodes, k);
        row.candidates = ranked.candidates;
        row.topTieCount = ranked.topTieCount;
        const linkedMsg = linkedReason(linkedCodes, row.candidates);
        if (linkedMsg) row.reasons.push(reason(linkedMsg));
        const tied = row.candidates.filter((c) => c.rank === 1);
        if (tied.length > 1) row.reasons.push(reason(`tie-at-top=${tied.map((c) => c.part).join('|')}`));
        row.reasons.push(reason(`top-tie-count=${row.topTieCount}`));
        row.status = 'isolated';
        stats.ambiguous--;
        stats.isolated++;
      }
    } catch {
      errors.push(issue('detail-identify-failed', id));
      row.reasons.push(reason('catalog-match-failed'));
    }
  }

  stats.errors = errors.length;
  stats.warnings = warnings.length;
  return { ok: errors.length === 0, errors, warnings, stats, photos: rows };
}

export default { DETAIL_SCAN_VERSION, scanDetailPhotos };
