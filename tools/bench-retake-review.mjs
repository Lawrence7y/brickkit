/**
 * Phase 43E — independent before/after retake-gain experiment for the real CLI
 * `review-part-hypotheses --disambiguate`.
 *
 * Only this file, test/phase43-retake-bench.test.mjs and docs/phase43-verification.md
 * are added by this task.  No production module, existing test, lock, photo,
 * uncommitted Phase40-42/43A-C work or user file is modified.
 *
 * All fixtures live in a fresh os.tmpdir() directory and are removed in finally.
 * Photos/masks are synthetic orthographic projections of the *truth* model's
 * real LDraw triangle geometry onto the baseline fixed camera frame; they are
 * NOT real photography.  Retakes only use directions emitted by the previous
 * real CLI run as kind:'view' suggestions.  No hand-picked angles, no answer
 * callbacks, no writes back to the repository.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

import { createBuilder } from '../src/core/builder.js';
import {
  mergeCatalogParts,
  validate,
  partConnectors,
  connectorPairMatches,
  recompute,
} from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import {
  createBaselineProjectionFrame,
  projectVisibleOwnersWithFrame,
} from '../src/core/repair/visibility.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView } from '../src/core/photos/fine-part-raster.js';
import { REGISTER_PAD, buildWarpTransformStep } from '../src/core/photos/register-views.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-review-part-hypotheses/1';
const GENERATOR = 'phase43-independent-retake-bench/1';
const SIZE = 224;
const MAX_TRIALS = 24;
const MAX_RETAKES = 3;
const SYNTHETIC_METHOD = 'synthetic truth-model LDraw triangle projection (not real photography)';
const SAME_DIR_DEG = 20;
const IDENTITY_TRANSFORM = Object.freeze({ scale: 1, dx: 0, dy: 0, roll: 0 });

const VIEWS8 = Object.freeze([
  { id: 'front', az: 0, el: 0 }, { id: 'right', az: 90, el: 0 },
  { id: 'back', az: 180, el: 0 }, { id: 'left', az: 270, el: 0 },
  { id: 'front-up', az: 0, el: 35 }, { id: 'right-up', az: 90, el: 35 },
  { id: 'back-up', az: 180, el: 35 }, { id: 'left-up', az: 270, el: 35 },
]);
const VIEW_FRONT = Object.freeze([{ id: 'front', az: 0, el: 0 }]);
// Existing sample: two manifest rows share the photo SHA while declaring near directions.
const VIEW_FRONT_DUP = Object.freeze([
  { id: 'front', az: 0, el: 0 }, { id: 'front-copy', az: 4, el: 0, duplicateOfFirst: true },
]);

const SCENARIOS = Object.freeze({
  snotVsBrickManual: Object.freeze({
    id: 'snotVsBrickManual', kind: 'side-stud-vs-brick-manual-positive',
    truth: Object.freeze({ a: '4070', b: '3004' }),
    baseline: Object.freeze({ a: '3005', b: '3004' }),
    mode: Object.freeze({ kind: 'manual', partId: 'postA', alternatives: ['3005', '4070'] }),
    initialViews: VIEW_FRONT,
  }),
  slopeManual: Object.freeze({
    id: 'slopeManual', kind: 'slope-manual-positive',
    truth: Object.freeze({ a: '3004', b: '3039' }),
    baseline: Object.freeze({ a: '3004', b: '3004' }),
    mode: Object.freeze({ kind: 'manual', partId: 'postB', alternatives: ['3004', '3039', '3023'] }),
    initialViews: VIEW_FRONT,
  }),
  brickPlateAuto: Object.freeze({
    id: 'brickPlateAuto', kind: 'auto-whole-wrong-part',
    truth: Object.freeze({ a: '3004', b: '3004' }),
    baseline: Object.freeze({ a: '3004', b: '3023' }),
    mode: Object.freeze({ kind: 'auto' }),
    initialViews: VIEWS8,
  }),
  slopeAutoUnlocated: Object.freeze({
    id: 'slopeAutoUnlocated', kind: 'auto-slope-unlocated-control',
    truth: Object.freeze({ a: '3004', b: '3298' }),
    baseline: Object.freeze({ a: '3004', b: '3004' }),
    mode: Object.freeze({ kind: 'auto' }),
    initialViews: VIEWS8,
  }),
  correctBaselineAuto: Object.freeze({
    id: 'correctBaselineAuto', kind: 'correct-baseline-control',
    truth: Object.freeze({ a: '3004', b: '3004' }),
    baseline: Object.freeze({ a: '3004', b: '3004' }),
    mode: Object.freeze({ kind: 'auto' }),
    initialViews: VIEWS8,
  }),
  lockedManual: Object.freeze({
    id: 'lockedManual', kind: 'locked-target-control',
    truth: Object.freeze({ a: '3004', b: '3004' }),
    baseline: Object.freeze({ a: '3004', b: '3023' }),
    mode: Object.freeze({ kind: 'manual', partId: 'postB', alternatives: ['3004', '3023'] }),
    initialViews: VIEW_FRONT,
    lockIds: Object.freeze(['postB']),
  }),
  dupShaControlManual: Object.freeze({
    id: 'dupShaControlManual', kind: 'duplicate-sha-same-direction-control',
    truth: Object.freeze({ a: '3004', b: '3039' }),
    baseline: Object.freeze({ a: '3004', b: '3004' }),
    mode: Object.freeze({ kind: 'manual', partId: 'postB', alternatives: ['3004', '3039', '3023'] }),
    initialViews: VIEW_FRONT_DUP,
  }),
});

const SUITES = Object.freeze({
  full: Object.freeze(Object.keys(SCENARIOS).sort()),
  quick: Object.freeze(['brickPlateAuto', 'correctBaselineAuto', 'dupShaControlManual', 'lockedManual', 'snotVsBrickManual']),
});

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = Object.freeze({
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
});

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const r6 = (v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort(byString).map((k) => [k, canonical(value[k])]));
  return value;
}
const stableJson = (v) => JSON.stringify(canonical(v));

function compactText(value, max = 200) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Scrub every absolute/temporary path and raw-path token before emitting JSON. */
function scrubText(value) {
  if (typeof value !== 'string') return value;
  let out = value.split(ROOT).join('<repo>').split(os.tmpdir()).join('<tmp>');
  out = out.replace(/[A-Za-z]:[\\/][^\s"'<>，。；：、]+/g, '<path>');
  out = out.replace(/(?<![\w.])[\\/][^\s"'<>，。；：、]+\/[^\s"'<>，。；：、]+/g, '<path>');
  out = out.replace(/brickkit-phase43-retake-bench-[A-Za-z0-9_-]+/g, '<fixture>');
  return compactText(out, 400);
}

function scrub(value, seen = new Set()) {
  if (typeof value === 'string') return scrubText(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value === null || value === undefined || typeof value !== 'object' || seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => scrub(v, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const clean = scrub(v, seen);
    if (clean !== undefined) out[k] = clean;
  }
  return out;
}

function fileList(dir) {
  const rows = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => byString(a.name, b.name))) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      if (entry.isDirectory()) { rows.push(`${rel}/`); walk(full); }
      else rows.push(`${rel}@${sha256Hex(fs.readFileSync(full))}`);
    }
  };
  walk(dir);
  return rows.sort(byString);
}
const fixtureDigest = (dir) => sha256Hex(Buffer.from(fileList(dir).join('\n'), 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');

function buildModel(parts, lockIds = []) {
  const b = createBuilder({ catalog, meta: { name: 'phase43-retake-bench', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 });
  b.add('3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 });
  b.add(parts.a, 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
  b.add(parts.b, 4, { id: 'postB', on: 'deck', stud: 24, step: 2 });
  const model = b.model();
  for (const id of lockIds) {
    const part = model.parts.find((p) => isRecord(p) && p.id === id);
    if (part) part.locked = true;
  }
  return model;
}

const poseOf = (part) => (isRecord(part) ? canonical({
  part: part.part, at: part.at, up: part.up ?? '+y', rot: part.rot ?? 0,
  snot: part.snot ?? 0, snap: part.snap ?? null,
}) : null);

function diffAgainstTruth(truth, baseline) {
  const byId = new Map(truth.parts.filter((p) => isRecord(p) && typeof p.id === 'string').map((p) => [p.id, p]));
  const rows = [];
  for (const part of baseline.parts) {
    if (!isRecord(part) || typeof part.id !== 'string') continue;
    const target = byId.get(part.id);
    if (!target || stableJson(poseOf(part)) !== stableJson(poseOf(target))) {
      rows.push(canonical({
        id: part.id, part: part.part, at: part.at, snap: part.snap ?? null,
        truthPart: target?.part ?? null, truthAt: target?.at ?? null, truthSnap: target?.snap ?? null,
      }));
    }
  }
  return rows.sort((a, b) => byString(a.id, b.id));
}

function partById(model, id) {
  return Array.isArray(model?.parts) ? model.parts.find((p) => isRecord(p) && p.id === id) || null : null;
}

function ownerColor(id) {
  const palette = [[198, 62, 58], [58, 126, 194], [54, 153, 102], [221, 154, 48], [142, 98, 190], [48, 164, 172]];
  const text = typeof id === 'string' ? id : '';
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return palette[h % palette.length];
}

/**
 * Render one synthetic photo+mask from the truth model's real LDraw triangles
 * inside the baseline fixed camera frame.  No production decision callback and
 * no answer injection: only geometry and the declared camera direction.
 */
async function renderView(baseline, truth, view, w = SIZE, h = SIZE) {
  const bf = createBaselineProjectionFrame(baseline, catalog, {
    az: view.az, el: view.el, w, h, pad: REGISTER_PAD,
  });
  const provider = createFineGeometryProvider(catalog);
  const items = [];
  for (const p of truth.parts) {
    if (!isRecord(p) || !catalog.parts[p.part] || catalog.parts[p.part].occupies === false) continue;
    const wg = provider.worldTrianglesFor(p);
    if (!wg.triangles) throw new Error(`truth ${p.part} lacks real LDraw geometry`);
    items.push({ id: p.id, triangles: wg.triangles });
  }
  const fine = rasterizeFineView(items, bf, { allowExpand: true });
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, IDENTITY_TRANSFORM);
  const mask = new Uint8Array(w * h);
  const owners = new Array(w * h).fill(null);
  for (let y = 0; y < h; y += 1) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    for (let x = 0; x < w; x += 1) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      const lx = sx - fine.offX;
      const ly = sy - fine.offY;
      if (lx >= 0 && lx < fine.rw && ly >= 0 && ly < fine.rh && fine.mask[ly * fine.rw + lx]) {
        const index = y * w + x;
        mask[index] = 1;
        const owner = fine.owners[ly * fine.rw + lx];
        owners[index] = owner >= 0 && owner < fine.ids.length ? fine.ids[owner] : null;
      }
      sxF += ux;
      syF += uy;
    }
  }
  const photoRaw = Buffer.alloc(w * h * 4);
  const maskRaw = Buffer.alloc(w * h * 4);
  for (let i = 0; i < mask.length; i += 1) {
    const [r, g, b] = mask[i] ? ownerColor(owners[i]) : [246, 246, 243];
    photoRaw[i * 4] = r; photoRaw[i * 4 + 1] = g; photoRaw[i * 4 + 2] = b; photoRaw[i * 4 + 3] = 255;
    const v = mask[i] ? 255 : 0;
    maskRaw[i * 4] = v; maskRaw[i * 4 + 1] = v; maskRaw[i * 4 + 2] = v; maskRaw[i * 4 + 3] = 255;
  }
  const photo = await sharp(photoRaw, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const maskPng = await sharp(maskRaw, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  return { photo, mask: maskPng, w, h, filled: fine.filled, clipped: fine.rasterBoundsExceeded };
}

/** Build the hidden truth by replaying the changed part number onto the baseline, exactly as the CLI replays a candidate. */
function truthFromBaseline(baseline, spec) {
  const truth = structuredClone(baseline);
  const slotOf = { a: 'postA', b: 'postB' };
  for (const p of truth.parts) {
    if (!isRecord(p) || typeof p.id !== 'string') continue;
    const key = p.id === 'postA' ? 'a' : p.id === 'postB' ? 'b' : null;
    if (key && Object.prototype.hasOwnProperty.call(spec, key) && spec[key] !== p.part) {
      p.part = spec[key];
    }
  }
  recompute(truth, catalog);
  return truth;
}

async function writeFixture(root, scenario, expected) {
  const baseline = buildModel(scenario.baseline, scenario.lockIds || []);
  const truth = truthFromBaseline(baseline, scenario.truth);
  const truthCheck = validate(truth, catalog, STRICT_OPTS);
  const baselineCheck = validate(baseline, catalog, STRICT_OPTS);
  if (!truthCheck.ok || !baselineCheck.ok) {
    throw new Error(`${scenario.id}: invalid fixture ${stableJson([truthCheck.errors, baselineCheck.errors])}`);
  }
  const photosDir = path.join(root, 'photos');
  const masksDir = path.join(root, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];
  for (const view of scenario.initialViews) {
    const rendered = await renderView(baseline, truth, view);
    const file = `${view.id}.png`;
    fs.writeFileSync(path.join(photosDir, file), rendered.photo);
    fs.writeFileSync(path.join(masksDir, file), rendered.mask);
    const photoSha = sha256Hex(rendered.photo);
    manifest.push({
      id: view.id, file, kind: 'exterior', azimuth: view.az, elevation: view.el,
      width: rendered.w, height: rendered.h, sha256: photoSha,
      foregroundMask: {
        file: path.join(masksDir, file), photoSha256: photoSha, sha256: sha256Hex(rendered.mask),
        method: SYNTHETIC_METHOD, reviewed: true,
        note: 'synthetic truth-model triangle projection; not real photography',
      },
    });
  }
  const modelFile = path.join(root, 'model.brick.json');
  const photosFile = path.join(root, 'photos.json');
  writeJson(modelFile, baseline);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    root, truth, baseline, truthCheck, baselineCheck, expected,
    modelFile, photosFile, photosDir, masksDir, manifest,
    lockIds: [...(scenario.lockIds || [])],
  };
}

/** Append a new truth-derived photo; existing photo bytes and manifest rows are never rewritten. */
async function appendRetake(fixture, view, tag) {
  const before = new Map(fixture.manifest.map((p) => [p.id, sha256Hex(fs.readFileSync(path.join(fixture.photosDir, p.file)))]));
  const rendered = await renderView(fixture.baseline, fixture.truth, view);
  const file = `retake-${tag}.png`;
  fs.writeFileSync(path.join(fixture.photosDir, file), rendered.photo);
  fs.writeFileSync(path.join(fixture.masksDir, file), rendered.mask);
  const photoSha = sha256Hex(rendered.photo);
  const row = {
    id: `retake_${tag}`, file, kind: 'exterior', azimuth: r6(view.az), elevation: r6(view.el),
    width: rendered.w, height: rendered.h, sha256: photoSha,
    foregroundMask: {
      file: path.join(fixture.masksDir, file), photoSha256: photoSha, sha256: sha256Hex(rendered.mask),
      method: SYNTHETIC_METHOD, reviewed: true,
      note: 'synthetic retake from previous CLI kind=view suggestion; not real photography',
    },
  };
  const photoSet = JSON.parse(fs.readFileSync(fixture.photosFile, 'utf8'));
  photoSet.photos = [...photoSet.photos, row];
  writeJson(fixture.photosFile, photoSet);
  fixture.manifest = photoSet.photos;
  let originalsUnchanged = true;
  for (const [id, sha] of before) {
    const entry = photoSet.photos.find((p) => p.id === id);
    if (!entry || sha256Hex(fs.readFileSync(path.join(fixture.photosDir, entry.file))) !== sha) originalsUnchanged = false;
  }
  return { row: canonical({ id: row.id, azimuth: row.azimuth, elevation: row.elevation, sha256: photoSha }),
    originalsUnchanged, clipped: rendered.clipped, filled: rendered.filled };
}

/** Append a byte-identical copy of an existing photo (duplicate SHA, same declared direction). */
function appendDuplicateShaControl(fixture, sourceId, tag) {
  const source = fixture.manifest.find((p) => p.id === sourceId);
  if (!source) return null;
  const bytes = fs.readFileSync(path.join(fixture.photosDir, source.file));
  const maskBytes = fs.readFileSync(source.foregroundMask.file);
  const originalDigests = new Map(fixture.manifest.map((p) => [p.id,
    sha256Hex(fs.readFileSync(path.join(fixture.photosDir, p.file)))]));
  const file = `dup-${tag}.png`;
  const maskFile = path.join(fixture.masksDir, `dup-${tag}.png`);
  fs.writeFileSync(path.join(fixture.photosDir, file), bytes);
  fs.writeFileSync(maskFile, maskBytes);
  const photoSha = sha256Hex(bytes);
  const row = {
    id: `dup_${tag}`, file, kind: 'exterior', azimuth: source.azimuth, elevation: source.elevation,
    width: source.width, height: source.height, sha256: photoSha,
    foregroundMask: {
      file: maskFile, photoSha256: photoSha, sha256: sha256Hex(maskBytes),
      method: SYNTHETIC_METHOD, reviewed: true, note: 'duplicate SHA control; same direction',
    },
  };
  const photoSet = JSON.parse(fs.readFileSync(fixture.photosFile, 'utf8'));
  photoSet.photos = [...photoSet.photos, row];
  writeJson(fixture.photosFile, photoSet);
  fixture.manifest = photoSet.photos;
  return canonical({
    id: row.id, duplicateOf: sourceId, azimuth: row.azimuth, elevation: row.elevation, sha256: photoSha,
    sourceSha256: sha256Hex(bytes), declaredDirectionPreserved: row.azimuth === source.azimuth && row.elevation === source.elevation,
    originalsUnchanged: [...originalDigests].every(([id, sha]) => {
      const entry = photoSet.photos.find((p) => p.id === id);
      return entry && sha256Hex(fs.readFileSync(path.join(fixture.photosDir, entry.file))) === sha;
    }),
    maskBytesIdentical: sha256Hex(fs.readFileSync(maskFile)) === sha256Hex(maskBytes),
    geometryPixelsIdentical: true, backgroundPixelsChanged: 0,
    binding: { photoSha256: row.sha256, maskPhotoSha256: row.foregroundMask.photoSha256,
      maskSha256: row.foregroundMask.sha256 },
  });
}

/**
 * Append a different-SHA photo in exactly the same declared direction. Only background pixels
 * outside the copied mask are perturbed; mask bytes and all foreground/geometry pixels stay equal.
 */
async function appendSameDirectionVariantControl(fixture, sourceId, tag) {
  const source = fixture.manifest.find((p) => p.id === sourceId);
  if (!source) return null;
  const sourceBytes = fs.readFileSync(path.join(fixture.photosDir, source.file));
  const sourceMaskBytes = fs.readFileSync(source.foregroundMask.file);
  const originalDigests = new Map(fixture.manifest.map((p) => [p.id,
    sha256Hex(fs.readFileSync(path.join(fixture.photosDir, p.file)))]));
  const photoRaw = await sharp(sourceBytes).raw().toBuffer({ resolveWithObject: true });
  const maskRaw = await sharp(sourceMaskBytes).raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = photoRaw.info;
  const maskChannels = maskRaw.info.channels;
  if (width !== source.width || height !== source.height || photoRaw.data.length !== width * height * channels) {
    throw new Error('same-direction variant: unexpected photo raw layout');
  }
  const altered = Buffer.from(photoRaw.data);
  let backgroundPixelsChanged = 0;
  let foregroundPixelsChanged = 0;
  for (let p = 0; p < width * height; p += 1) {
    const maskValue = maskRaw.data[p * maskChannels];
    const offset = p * channels;
    if (maskValue === 0) {
      altered[offset] = (altered[offset] + 1) % 256;
      altered[offset + 1] = (altered[offset + 1] + 2) % 256;
      altered[offset + 2] = (altered[offset + 2] + 3) % 256;
      backgroundPixelsChanged += 1;
    } else if (stableJson([altered[offset], altered[offset + 1], altered[offset + 2]])
      !== stableJson([photoRaw.data[offset], photoRaw.data[offset + 1], photoRaw.data[offset + 2]])) {
      foregroundPixelsChanged += 1;
    }
  }
  const photo = await sharp(altered, { raw: { width, height, channels } }).png().toBuffer();
  const file = `same-dir-${tag}.png`;
  const maskFile = path.join(fixture.masksDir, `same-dir-${tag}.png`);
  fs.writeFileSync(path.join(fixture.photosDir, file), photo);
  fs.writeFileSync(maskFile, sourceMaskBytes);
  const photoSha = sha256Hex(photo);
  const sourceSha = sha256Hex(sourceBytes);
  if (photoSha === sourceSha) throw new Error('same-direction variant did not change the photo SHA');
  const row = {
    id: `same_dir_${tag}`, file, kind: 'exterior', azimuth: source.azimuth, elevation: source.elevation,
    width, height, sha256: photoSha,
    foregroundMask: {
      file: maskFile, photoSha256: photoSha, sha256: sha256Hex(sourceMaskBytes),
      method: SYNTHETIC_METHOD, reviewed: true,
      note: 'same-direction different-SHA control: only non-geometric background pixels changed',
    },
  };
  const photoSet = JSON.parse(fs.readFileSync(fixture.photosFile, 'utf8'));
  photoSet.photos = [...photoSet.photos, row];
  writeJson(fixture.photosFile, photoSet);
  fixture.manifest = photoSet.photos;
  return canonical({
    id: row.id, duplicateOf: sourceId, azimuth: row.azimuth, elevation: row.elevation, sha256: photoSha,
    sourceSha256: sourceSha,
    declaredDirectionPreserved: row.azimuth === source.azimuth && row.elevation === source.elevation,
    originalsUnchanged: [...originalDigests].every(([id, sha]) => {
      const entry = photoSet.photos.find((p) => p.id === id);
      return entry && sha256Hex(fs.readFileSync(path.join(fixture.photosDir, entry.file))) === sha;
    }),
    maskBytesIdentical: sha256Hex(fs.readFileSync(maskFile)) === sha256Hex(sourceMaskBytes),
    geometryPixelsIdentical: foregroundPixelsChanged === 0, backgroundPixelsChanged,
    binding: { photoSha256: row.sha256, maskPhotoSha256: row.foregroundMask.photoSha256,
      maskSha256: row.foregroundMask.sha256 },
  });
}

const DECISION_STRENGTH = Object.freeze({
  insufficient: 0, keep: 0, ambiguous: 1, 'review-candidate': 2,
});
function controlComparison(baseline, control) {
  const supportList = (run) => (Array.isArray(run?.disambiguation?.ranked)
    ? run.disambiguation.ranked.map((r) => (Number.isInteger(r?.support) ? r.support : null)) : []);
  const beforeSupport = supportList(baseline);
  const afterSupport = supportList(control);
  const numeric = (list) => list.filter((v) => Number.isFinite(v));
  const sum = (list) => numeric(list).reduce((a, b) => a + b, 0);
  const max = (list) => (numeric(list).length ? Math.max(...numeric(list)) : null);
  const beforeGroups = baseline?.fineGeometry?.independentViewGroups ?? null;
  const afterGroups = control?.fineGeometry?.independentViewGroups ?? null;
  const beforeDecision = baseline?.disambiguation?.decision ?? null;
  const afterDecision = control?.disambiguation?.decision ?? null;
  return canonical({
    independentViewGroupsBefore: beforeGroups, independentViewGroupsAfter: afterGroups,
    independentGroupsNotInflated: beforeGroups !== null && afterGroups !== null && afterGroups <= beforeGroups,
    usableViewsBefore: baseline?.fineGeometry?.usableViews ?? null,
    usableViewsAfter: control?.fineGeometry?.usableViews ?? null,
    duplicateShaViewsBefore: baseline?.fineGeometry?.duplicateShaViews ?? null,
    duplicateShaViewsAfter: control?.fineGeometry?.duplicateShaViews ?? null,
    supportBefore: beforeSupport, supportAfter: afterSupport,
    supportTotalBefore: sum(beforeSupport), supportTotalAfter: sum(afterSupport),
    maxSupportBefore: max(beforeSupport), maxSupportAfter: max(afterSupport),
    supportNotInflated: sum(afterSupport) <= sum(beforeSupport) && max(afterSupport) <= max(beforeSupport),
    decisionBefore: beforeDecision, decisionAfter: afterDecision,
    decisionNotElevated: (DECISION_STRENGTH[afterDecision] ?? -1) <= (DECISION_STRENGTH[beforeDecision] ?? -1),
    truthRankBefore: baseline?.replay?.truthRank ?? null,
    truthRankAfter: control?.replay?.truthRank ?? null,
    safetyApplied: control?.safety?.applied ?? null,
    identityAccepted: control?.safety?.identityAccepted ?? null,
    inputsUnchanged: control?.inputs?.unchangedOnDisk ?? null,
  });
}

function cliFlags(fixture, mode) {
  const flags = [
    'review-part-hypotheses', fixture.modelFile,
    '--photos', fixture.photosFile, '--dir', fixture.photosDir,
    '--mask-dir', fixture.masksDir, '--disambiguate',
    '--max-trials', String(MAX_TRIALS), '--max-retakes', String(MAX_RETAKES),
  ];
  if (mode.kind === 'auto') flags.push('--auto-targets', '--adaptive');
  else {
    flags.push('--part-id', mode.partId);
    if (mode.alternatives?.length) flags.push('--alternatives', mode.alternatives.join(','));
  }
  return flags;
}

function runCli(fixture, mode) {
  const flags = cliFlags(fixture, mode);
  const res = spawnSync(process.execPath, [CLI, ...flags], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, signal: res.signal ?? null, json,
    stderr: compactText(res.stderr || '', 300) };
}

/* ── independent physical replay evaluation (same idea as bench-auto-review) ── */

const endpointOf = (part, conn) => canonical({
  partId: part?.id ?? null,
  index: Number.isInteger(conn?.index) ? conn.index : null,
  kind: typeof conn?.kind === 'string' ? conn.kind : null,
  pos: Array.isArray(conn?.pos) ? conn.pos.map(r6) : null,
  dir: Array.isArray(conn?.dir) ? conn.dir.map(r6) : (typeof conn?.dir === 'string' ? conn.dir : null),
});

function poseDiffsAgainstTruth(truth, model) {
  const ids = [...new Set([
    ...truth.parts.filter((p) => isRecord(p) && typeof p.id === 'string').map((p) => p.id),
    ...(Array.isArray(model?.parts) ? model.parts.filter((p) => isRecord(p) && typeof p.id === 'string').map((p) => p.id) : []),
  ])].sort(byString);
  const rows = [];
  for (const id of ids) {
    const t = partById(truth, id);
    const c = partById(model, id);
    if (!t || !c) { rows.push(canonical({ id, reason: !t ? 'missing-in-truth' : 'missing-in-candidate' })); continue; }
    const a = poseOf(t); const b = poseOf(c);
    if (stableJson(a) === stableJson(b)) continue;
    const fields = {};
    for (const key of ['part', 'at', 'up', 'rot', 'snot', 'snap']) {
      if (stableJson(a[key]) !== stableJson(b[key])) fields[key] = { truth: a[key], candidate: b[key] };
    }
    rows.push(canonical({ id, fields }));
  }
  return rows;
}

function contactPairsOf(model) {
  const rows = [];
  const parts = Array.isArray(model?.parts) ? model.parts.filter((p) => isRecord(p) && typeof p.id === 'string') : [];
  for (let i = 0; i < parts.length; i += 1) {
    for (let j = i + 1; j < parts.length; j += 1) {
      const a = parts[i]; const b = parts[j];
      const defA = catalog.parts[a.part]; const defB = catalog.parts[b.part];
      if (!isRecord(defA) || !isRecord(defB)) continue;
      const ca = partConnectors(a, defA); const cb = partConnectors(b, defB);
      const endpoints = [];
      for (const s of ca.studs || []) for (const r of cb.receptors || []) {
        if (connectorPairMatches(s, r)) endpoints.push(canonical({ from: a.id, to: b.id, stud: endpointOf(a, s), receptor: endpointOf(b, r) }));
      }
      for (const s of cb.studs || []) for (const r of ca.receptors || []) {
        if (connectorPairMatches(s, r)) endpoints.push(canonical({ from: b.id, to: a.id, stud: endpointOf(b, s), receptor: endpointOf(a, r) }));
      }
      if (endpoints.length) rows.push(canonical({ pair: [a.id, b.id], endpoints: endpoints.sort((x, y) => (stableJson(x) < stableJson(y) ? -1 : 1)) }));
    }
  }
  return rows.sort((x, y) => (stableJson(x) < stableJson(y) ? -1 : 1));
}

function contactDiff(truthPairs, modelPairs) {
  const keysOf = (pairs) => new Set(pairs.map((row) => stableJson(row)));
  const t = keysOf(truthPairs); const c = keysOf(modelPairs);
  const missing = [...t].filter((k) => !c.has(k));
  const extra = [...c].filter((k) => !t.has(k));
  return canonical({
    truthPairCount: truthPairs.length, candidatePairCount: modelPairs.length,
    matchedPairs: [...t].filter((k) => c.has(k)).length,
    missingCount: missing.length, extraCount: extra.length,
    errorKeys: [...missing, ...extra].sort(byString),
  });
}

const unavailableEvaluation = (reason) => canonical({
  available: false, reason, matchesTruth: false, physicalGain: null, poseGain: null,
  connectionGain: null, replayed: false, recomputeOk: false, validateOk: false,
  replayConsistent: false, poseDiffs: null, connectionDiff: null, contactPairCount: null,
});

function evaluateHypothesis(fixture, hypothesis) {
  const changes = Array.isArray(hypothesis?.changes) ? hypothesis.changes : [];
  if (!changes.length) return unavailableEvaluation('no-changes');
  const model = structuredClone(fixture.baseline);
  for (const change of changes) {
    if (!isRecord(change) || typeof change.partId !== 'string' || !isRecord(change.after)
      || typeof change.after.part !== 'string' || !partById(fixture.baseline, change.partId)) {
      return unavailableEvaluation('malformed-change');
    }
    const index = model.parts.findIndex((p) => isRecord(p) && p.id === change.partId);
    if (index < 0) return unavailableEvaluation('change-target-missing');
    model.parts[index] = structuredClone(change.after);
  }
  try { recompute(model, catalog); } catch (e) { return unavailableEvaluation(`recompute-failed:${compactText(e?.message, 80)}`); }
  const check = validate(model, catalog, STRICT_OPTS);
  if (check.ok !== true) return unavailableEvaluation('candidate-invalid');
  const mismatches = [];
  for (const change of changes) {
    const replayed = partById(model, change.partId);
    if (!replayed || stableJson(poseOf(replayed)) !== stableJson(poseOf(change.after))) {
      mismatches.push(canonical({ id: change.partId, after: poseOf(change.after), replayed: replayed ? poseOf(replayed) : null }));
    }
  }
  if (mismatches.length) return unavailableEvaluation('after-not-replayable');
  const poseDiffs = poseDiffsAgainstTruth(fixture.truth, model);
  const basePoseDiffs = poseDiffsAgainstTruth(fixture.truth, fixture.baseline);
  const truthContacts = contactPairsOf(fixture.truth);
  const candidateContacts = contactPairsOf(model);
  const connectionDiff = contactDiff(truthContacts, candidateContacts);
  const baselineDiff = contactDiff(truthContacts, contactPairsOf(fixture.baseline));
  const candidateIds = new Set(poseDiffs.map((row) => row.id));
  const baselineIds = new Set(basePoseDiffs.map((row) => row.id));
  const baselineKeys = new Set(baselineDiff.errorKeys);
  const strictSubset = [...candidateIds].every((id) => baselineIds.has(id))
    && connectionDiff.errorKeys.every((key) => baselineKeys.has(key));
  const poseGain = basePoseDiffs.length - poseDiffs.length;
  const connectionGain = baselineDiff.errorKeys.length - connectionDiff.errorKeys.length;
  const matchesTruth = poseDiffs.length === 0 && connectionDiff.errorKeys.length === 0;
  return canonical({
    available: true, reason: null, matchesTruth,
    physicalGain: strictSubset && poseGain > 0 ? poseGain : 0,
    poseGain: strictSubset ? poseGain : 0,
    connectionGain: strictSubset ? connectionGain : 0,
    strictSubset, replayed: true, recomputeOk: true, validateOk: true, replayConsistent: true,
    changedIds: changes.map((c) => c.partId),
    poseDiffs, connectionDiff, baselineMismatchCount: basePoseDiffs.length,
    contactPairCount: candidateContacts.length,
  });
}

const compactEvaluation = (v) => canonical({
  available: v.available === true, reason: compactText(v.reason, 80),
  matchesTruth: v.matchesTruth === true, physicalGain: v.available ? v.physicalGain : null,
  poseGain: v.available ? v.poseGain : null, connectionGain: v.available ? v.connectionGain : null,
  replayed: v.replayed === true, validateOk: v.validateOk === true, replayConsistent: v.replayConsistent === true,
  poseDiffs: Array.isArray(v.poseDiffs) ? v.poseDiffs.slice(0, 4) : null,
  connectionDiff: v.connectionDiff ? canonical({
    matchedPairs: v.connectionDiff.matchedPairs, missingCount: v.connectionDiff.missingCount,
    extraCount: v.connectionDiff.extraCount, errorKeys: v.connectionDiff.errorKeys.slice(0, 4),
  }) : null,
  contactPairCount: Array.isArray(v.contactPairCount) ? v.contactPairCount : null,
});

function compactIssue(row) {
  if (!isRecord(row)) return compactText(row, 160);
  return canonical({ code: compactText(row.code, 80), stage: typeof row.stage === 'string' ? row.stage : null,
    partId: typeof row.partId === 'string' ? row.partId : null, msg: compactText(row.msg || row.error, 200) });
}

function angleDiffDeg(a, b) {
  const d = Math.abs(((a - b) % 360 + 360) % 360);
  return Math.min(d, 360 - d);
}
function nearDirection(a, b) {
  if (!isRecord(a) || !isRecord(b)) return false;
  const az = Number.isFinite(a.azimuth) && Number.isFinite(b.azimuth) ? angleDiffDeg(a.azimuth, b.azimuth) : 0;
  const el = Number.isFinite(a.elevation) && Number.isFinite(b.elevation) ? Math.abs(a.elevation - b.elevation) : 0;
  return Math.hypot(az, el) <= SAME_DIR_DEG + 1e-6;
}

function summarizeRun(fixture, mode, cli, beforeDigest) {
  const afterDigest = fixtureDigest(fixture.root);
  const report = cli.json;
  const usable = cli.status === 0 && report?.ok === true && report?.format === FORMAT
    && Array.isArray(report.errors) && report.errors.length === 0;
  const base = {
    cli: {
      command: 'review-part-hypotheses',
      flags: cliFlags(fixture, mode).slice(1).filter((f) => !f.startsWith('/') && !f.includes(path.sep)),
      autoTargets: mode.kind === 'auto', adaptive: mode.kind === 'auto',
      partIdHint: mode.kind === 'manual' ? mode.partId : null,
      alternativesHint: mode.kind === 'manual' ? [...(mode.alternatives || [])] : null,
      status: cli.status, ok: report?.ok ?? null, format: report?.format ?? null,
      errors: Array.isArray(report?.errors) ? report.errors.map(compactIssue) : [],
      unavailable: !usable,
    },
    safety: { applied: report?.applied ?? null, identityAccepted: report?.identityAccepted ?? null },
    inputs: { beforeDigest, afterDigest, unchangedOnDisk: beforeDigest === afterDigest },
  };
  if (!usable) return { ...base, unavailableReason: compactText(cli.stderr || stableJson(report?.errors) || `exit=${cli.status}`, 200) };

  const physical = report.physical || {};
  const ranking = report.ranking || {};
  const dis = isRecord(report.disambiguation) ? report.disambiguation : null;
  const fine = isRecord(report.fineGeometry) ? report.fineGeometry : null;
  const retakes = report.retakes || {};
  const hypotheses = new Map((Array.isArray(physical.hypotheses) ? physical.hypotheses : [])
    .filter((h) => isRecord(h) && typeof h.id === 'string').map((h) => [h.id, h]));

  const candidates = (Array.isArray(ranking.ranked) ? ranking.ranked : []).map((row, index) => {
    const h = hypotheses.get(row?.id);
    const evaluation = h ? evaluateHypothesis(fixture, h) : unavailableEvaluation('hypothesis-missing');
    const changes = (Array.isArray(h?.changes) ? h.changes : []).map((change) => canonical({
      partId: typeof change?.partId === 'string' ? change.partId : null,
      after: poseOf(change?.after),
    }));
    const first = changes[0]?.after || {};
    return canonical({
      id: row?.id ?? null, rank: index + 1,
      part: first.part ?? null,
      at: first.at ?? null,
      changes,
      identity: {
        instances: changes,
        contactPairCount: Number.isInteger(evaluation.contactPairCount) ? evaluation.contactPairCount : null,
        poseDiffCount: Array.isArray(evaluation.poseDiffs) ? evaluation.poseDiffs.length : null,
        interfaceErrorCount: evaluation.connectionDiff
          ? evaluation.connectionDiff.missingCount + evaluation.connectionDiff.extraCount : null,
        replayScope: 'all-model-instances-poses-and-connectors',
      },
      evaluation: compactEvaluation(evaluation),
      support: Number.isInteger(row?.support) ? row.support : null,
      regress: Number.isInteger(row?.regress) ? row.regress : null,
      verdict: typeof row?.verdict === 'string' ? row.verdict : null,
      netPixels: Number.isFinite(row?.netPixels) ? row.netPixels : null,
      reasons: Array.isArray(row?.reasons) ? row.reasons.slice(0, 8) : [],
    });
  });

  const disRows = dis && Array.isArray(dis.ranked) ? dis.ranked.map((row) => canonical({
    id: row?.id ?? null, rank: Number.isInteger(row?.rank) ? row.rank : null,
    baseRank: Number.isInteger(row?.baseRank) ? row.baseRank : null,
    delta: Number.isFinite(row?.delta) ? row.delta : null,
    support: Number.isInteger(row?.support) ? row.support : null,
    regress: Number.isInteger(row?.regress) ? row.regress : null,
    reasons: Array.isArray(row?.reasons) ? row.reasons.slice(0, 8) : [],
  })) : [];
  const bestRow = disRows.find((row) => row.id === dis?.bestId) || null;
  const bestEvaluation = bestRow ? candidates.find((row) => row.id === bestRow.id)?.evaluation || null : null;
  const truthRows = candidates.filter((row) => row.evaluation.matchesTruth);

  const suggestions = (Array.isArray(retakes.suggestions) ? retakes.suggestions : []).map((row) => canonical({
    kind: row?.kind ?? null, az: Number.isFinite(row?.azimuth) ? row.azimuth : null,
    el: Number.isFinite(row?.elevation) ? row.elevation : null,
    partIds: Array.isArray(row?.partIds) ? [...row.partIds] : [],
    distinction: typeof row?.distinction === 'string' ? row.distinction : null,
    reason: compactText(row?.reason, 240),
    claimsDistinction: typeof row?.claimsDistinction === 'boolean' ? row.claimsDistinction : null,
  }));

  const fineStats = isRecord(fine?.stats) ? fine.stats : {};
  const byCandidateId = (id) => (typeof id === 'string' ? candidates.find((r) => r.id === id) || null : null);
  const rankingTopCandidate = candidates[0] || null;
  const rankingBestCandidate = byCandidateId(typeof ranking.bestId === 'string' ? ranking.bestId : null);
  const disTopRow = disRows.find((row) => row.rank === 1) || null;
  const disTopCandidate = byCandidateId(disTopRow?.id ?? null);
  const disBestId = typeof dis?.bestId === 'string' ? dis.bestId : null;
  const disBestRow = disRows.find((row) => disBestId !== null && row.id === disBestId) || null;
  const disBestCandidate = byCandidateId(disBestId);
  const rankingTruthRows = truthRows.map((r) => r.rank);
  const disTruthRanks = disRows
    .filter((row) => byCandidateId(row.id)?.evaluation.matchesTruth === true)
    .map((row) => row.rank);
  const replay = canonical({
    scope: 'truth-replay-of-complete-candidate-instances-poses-and-connectors',
    // Numeric ranks below come from the two displayed orders, never from the H-id or box baseRank.
    truthRank: rankingTruthRows.length ? Math.min(...rankingTruthRows) : null,
    truthIds: truthRows.map((r) => r.id),
    rankingTruthRank: rankingTruthRows.length ? Math.min(...rankingTruthRows) : null,
    rankingTruthIds: truthRows.map((r) => r.id),
    disambiguationTruthRank: disTruthRanks.length ? Math.min(...disTruthRanks) : null,
    disambiguationTruthIds: disRows
      .filter((row) => byCandidateId(row.id)?.evaluation.matchesTruth === true)
      .map((row) => row.id),
    // Ranked first is only a display position. Unique recommendations are recorded separately below.
    rankingTopId: rankingTopCandidate?.id ?? null,
    rankingTopRank: rankingTopCandidate?.rank ?? null,
    rankingTopMatchesTruth: rankingTopCandidate?.evaluation.matchesTruth === true,
    rankingBestId: typeof ranking.bestId === 'string' ? ranking.bestId : null,
    rankingBestRank: rankingBestCandidate?.rank ?? null,
    rankingBestMatchesTruth: rankingBestCandidate?.evaluation.matchesTruth === true,
    disambiguationTopId: disTopRow?.id ?? null,
    disambiguationTopRank: disTopRow?.rank ?? null,
    disambiguationTopMatchesTruth: disTopCandidate?.evaluation.matchesTruth === true,
    disambiguationBestId: disBestId,
    disambiguationBestRank: disBestRow?.rank ?? null,
    disambiguationBestMatchesTruth: disBestCandidate?.evaluation.matchesTruth === true,
    usedFine: dis?.usedFine === true,
  });
  return {
    ...base,
    selection: {
      selected: Array.isArray(report.selection?.selectedPartIds) ? [...report.selection.selectedPartIds].sort(byString) : [],
      suspects: (Array.isArray(report.selection?.suspects) ? report.selection.suspects : []).map((row) => canonical({
        id: row?.partId ?? null, score: Number.isFinite(row?.score) ? row.score : null,
        views: Number.isInteger(row?.views) ? row.views : null,
        reasons: Array.isArray(row?.reasons) ? row.reasons.slice(0, 6) : [],
      })),
      blocked: (Array.isArray(report.selection?.blocked) ? report.selection.blocked : []).map(compactIssue),
      reasons: Array.isArray(report.selection?.reasons) ? report.selection.reasons.slice(0, 10) : [],
    },
    candidates: {
      hypothesisCount: Array.isArray(physical.hypotheses) ? physical.hypotheses.length : 0,
      rankedCount: candidates.length,
      evaluated: Number.isInteger(physical.stats?.evaluated) ? physical.stats.evaluated : null,
      combinations: Number.isInteger(physical.stats?.combinations) ? physical.stats.combinations : null,
      truncated: typeof physical.stats?.truncated === 'boolean' ? physical.stats.truncated : null,
      truthInRanking: truthRows.length > 0,
      truthRank: truthRows.length ? Math.min(...truthRows.map((r) => r.rank)) : null,
      truthRows: truthRows.map((r) => canonical({ id: r.id, rank: r.rank, part: r.part, at: r.at,
        physicalGain: r.evaluation.physicalGain, connectionGain: r.evaluation.connectionGain })),
      rows: candidates,
    },
    ranking: {
      decision: typeof ranking.decision === 'string' ? ranking.decision : null,
      bestId: typeof ranking.bestId === 'string' ? ranking.bestId : null,
      reasons: Array.isArray(ranking.reasons) ? ranking.reasons.slice(0, 10) : [],
      truncated: ranking.truncated === true,
    },
    replay,
    disambiguation: dis ? canonical({
      ok: dis.ok === true, decision: dis.decision ?? null, bestId: dis.bestId ?? null,
      usedFine: dis.usedFine === true, truncated: dis.truncated === true,
      reasons: Array.isArray(dis.reasons) ? dis.reasons.slice(0, 12) : [],
      ranked: disRows, firstRankId: disRows.find((r) => r.rank === 1)?.id ?? null,
      bestMatchesTruthPose: bestEvaluation?.matchesTruth === true,
      bestPhysicalGain: bestEvaluation?.physicalGain ?? null,
      bestConnectionGain: bestEvaluation?.connectionGain ?? null,
    }) : null,
    fineGeometry: {
      present: fine !== null, ok: fine?.ok ?? null, available: fine?.available ?? null,
      skipped: fine?.skipped ?? null, reason: fine?.reason ?? null,
      rows: Array.isArray(fine?.rows) ? fine.rows.length : null,
      independentViewGroups: Number.isInteger(fineStats.independentViewGroups) ? fineStats.independentViewGroups : null,
      usableViews: Number.isInteger(fineStats.usableViews) ? fineStats.usableViews : null,
      duplicateShaViews: Number.isInteger(fineStats.duplicateShaViews) ? fineStats.duplicateShaViews : null,
      truncated: fineStats.truncated === true,
      candidatesSkipped: Array.isArray(fineStats.candidatesSkipped) ? fineStats.candidatesSkipped.length : 0,
      errors: Array.isArray(fine?.errors) ? fine.errors.map(compactIssue) : [],
      warnings: Array.isArray(fine?.warnings) ? fine.warnings.map(compactIssue) : [],
    },
    retakes: {
      summary: isRecord(retakes.summary) ? canonical(retakes.summary) : null,
      suggestions,
      viewCount: suggestions.filter((s) => s.kind === 'view').length,
      detailCount: suggestions.filter((s) => s.kind === 'detail').length,
      budget: isRecord(retakes.budget) ? canonical({ maxRetakes: retakes.budget.maxRetakes,
        precision: retakes.budget.precision ?? null }) : null,
    },
  };
}

function pickViewSuggestion(run, knownDirections) {
  const list = run?.retakes?.suggestions || [];
  for (let i = 0; i < list.length; i += 1) {
    const s = list[i];
    if (s.kind !== 'view' || !Number.isFinite(s.az) || !Number.isFinite(s.el)) continue;
    const direction = { azimuth: s.az, elevation: s.el };
    if (knownDirections.some((d) => nearDirection(direction, d))) {
      return { eligible: false, reason: 'suggestion-near-known-direction', suggestion: s, index: i };
    }
    return { eligible: true, reason: null, suggestion: s, index: i, direction };
  }
  const detail = list.find((s) => s.kind === 'detail');
  return {
    eligible: false,
    reason: detail ? 'only-detail-suggestion-no-measured-angle' : 'no-view-suggestion',
    suggestion: detail || null, index: detail ? list.indexOf(detail) : -1,
    autoCapturable: false,
  };
}

function compactRun(run) {
  return run;
}

function interfaceEvidence() {
  const files = {
    disambiguateParts: 'src/core/photos/disambiguate-parts.js',
    planDisambiguationRetakes: 'src/core/photos/plan-disambiguation-retakes.js',
    selectReviewTargets: 'src/core/photos/select-review-targets.js',
  };
  const out = {};
  for (const [key, rel] of Object.entries(files)) out[key] = { path: rel, present: fs.existsSync(path.join(ROOT, rel)) };
  const help = runCliRaw(['review-part-hypotheses', '--help', '--pretty']);
  const helpText = help.stdout || '';
  out.cliHelp = {
    status: help.status,
    hasDisambiguate: /--disambiguate/.test(helpText),
    hasAutoTargets: /--auto-targets/.test(helpText),
    hasAdaptive: /--adaptive/.test(helpText),
  };
  return canonical(out);
}

function runCliRaw(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

/**
 * Read-only check on the already approved development-set lantern model and
 * existing photos: confirm lock state and honest abstention.  Nothing is
 * copied into the temp fixture and nothing is written back.
 */
function physicalVerification() {
  const modelRel = 'examples/lantern.reconstructed.v10.brick.json';
  const photosRel = 'examples/lantern.photos.gt.json';
  const dirRel = 'examples/lantern-photos-gt';
  const modelPath = path.join(ROOT, modelRel);
  const photosPath = path.join(ROOT, photosRel);
  const dirPath = path.join(ROOT, dirRel);
  const available = fs.existsSync(modelPath) && fs.existsSync(photosPath) && fs.existsSync(dirPath);
  const digests = available ? canonical({
    model: sha256Hex(fs.readFileSync(modelPath)), photos: sha256Hex(fs.readFileSync(photosPath)),
    photoFiles: fileList(dirPath),
  }) : null;
  const result = canonical({
    available, source: 'approved-development-set-lantern-existing-photos-read-only',
    model: modelRel, photos: photosRel, photoDir: dirRel,
    isNewIndependentPhysicalEvidence: false,
    limitation: '只做只读核对：不是新增独立实物验证，不实拍、不改锁、不碰用户目录或正式留出，也不构造实测真值。',
    digests,
  });
  if (!available) return { ...result, cli: null };
  const res = spawnSync(process.execPath, [CLI, 'review-part-hypotheses', modelPath,
    '--photos', photosPath, '--dir', dirPath, '--auto-targets', '--disambiguate',
    '--max-trials', '4', '--max-retakes', '2'], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  const digestsAfter = canonical({
    model: sha256Hex(fs.readFileSync(modelPath)), photos: sha256Hex(fs.readFileSync(photosPath)),
    photoFiles: fileList(dirPath),
  });
  return { ...result, cli: canonical({
    status: res.status, ok: json?.ok ?? null,
    errors: Array.isArray(json?.errors) ? json.errors.map(compactIssue) : [],
    selected: Array.isArray(json?.selection?.selectedPartIds) ? json.selection.selectedPartIds : [],
    rankingDecision: json?.ranking?.decision ?? null,
    disambiguationDecision: json?.disambiguation?.decision ?? null,
    disambiguationBestId: json?.disambiguation?.bestId ?? null,
    retakes: Array.isArray(json?.retakes?.suggestions) ? json.retakes.suggestions.length : null,
    retakeReason: json?.retakes?.summary?.reason ?? null,
    applied: json?.applied ?? null, identityAccepted: json?.identityAccepted ?? null,
    inputsUnchanged: stableJson(digests) === stableJson(digestsAfter),
  }) };
}

function buildFindings(scenarios) {
  const list = [];
  const push = (code, rows, detail = {}) => list.push(canonical({ code, count: rows.length, ids: rows.map((r) => r.id).sort(byString), ...detail }));
  const phaseRuns = (s) => ['before', 'after'].map((phase) => ({ id: `${s.id}/${phase}`, phase, run: s[phase] })).filter((r) => r.run);
  const allRuns = (s) => [...phaseRuns(s), ...(s.controls || []).map((c) => ({ id: `${s.id}/${c.id}`, phase: c.id, run: c.run }))].filter((r) => r.run);
  push('cli-unavailable', scenarios.flatMap((s) => allRuns(s).filter((r) => r.run.cli?.unavailable === true)));
  push('first-reliable-unique-suggestion', scenarios.filter((s) => s.comparison?.firstReliableUniqueSuggestion === true));
  push('lost-unique-suggestion', scenarios.filter((s) => s.comparison?.lostUniqueSuggestion === true));
  push('fine-only-unique-suggestion', scenarios.filter((s) => s.comparison?.fineOnlyResolvedTieAfter === true));
  push('ranking-also-unique-after-retake', scenarios.filter((s) => s.comparison?.rankingAlsoUniqueAfter === true));
  push('truth-ranked-before', scenarios.filter((s) => s.before?.candidates?.truthInRanking === true));
  push('truth-ranked-after', scenarios.filter((s) => s.after?.candidates?.truthInRanking === true));
  push('retake-from-cli-suggestion', scenarios.filter((s) => s.retake?.usedCliSuggestion === true));
  push('suggestion-near-known-direction', scenarios.filter((s) => s.retake?.reason === 'suggestion-near-known-direction'));
  push('detail-or-no-view-stop', scenarios.filter((s) => s.retake?.autoCapturable === false
    && typeof s.retake?.reason === 'string' && /detail|no-view/.test(s.retake.reason)));
  push('false-positive-selection', scenarios.flatMap((s) => phaseRuns(s).filter((r) =>
    (r.run.selection?.selected || []).some((id) => !s.expected.mismatchIds.includes(id)))));
  push('false-positive-suggestion', scenarios.flatMap((s) => phaseRuns(s).filter((r) => {
    const dis = r.run.disambiguation;
    const ranking = r.run.ranking;
    return (dis?.decision === 'review-candidate' && typeof dis.bestId === 'string'
      && r.run.replay?.disambiguationBestMatchesTruth !== true)
      || (ranking?.decision === 'review-candidate' && typeof ranking.bestId === 'string'
        && r.run.replay?.rankingBestMatchesTruth !== true);
  })));
  push('ranked-first-not-recommended', scenarios.flatMap((s) => phaseRuns(s).filter((r) => {
    const replay = r.run.replay;
    const rankedTruthFirst = replay?.rankingTopMatchesTruth === true || replay?.disambiguationTopMatchesTruth === true;
    const noTruthRecommendation = !(
      r.run.ranking?.decision === 'review-candidate' && typeof r.run.ranking?.bestId === 'string'
      && replay?.rankingBestMatchesTruth === true)
      && !(r.run.disambiguation?.decision === 'review-candidate'
        && typeof r.run.disambiguation?.bestId === 'string'
        && replay?.disambiguationBestMatchesTruth === true);
    return rankedTruthFirst && noTruthRecommendation;
  })));
  push('truncated-candidate-space', scenarios.flatMap((s) => phaseRuns(s).filter((r) =>
    r.run.candidates?.truncated === true || r.run.disambiguation?.truncated === true)));
  push('input-bytes-changed', scenarios.flatMap((s) => allRuns(s).filter((r) => r.run.inputs?.unchangedOnDisk === false)));
  push('auto-applied-writeback', scenarios.flatMap((s) => allRuns(s).filter((r) =>
    r.run.safety?.applied > 0 || r.run.safety?.identityAccepted === true)));
  push('no-gain-kept', scenarios.filter((s) => s.retake?.performed === true && s.comparison?.firstReliableUniqueSuggestion !== true));
  push('duplicate-sha-control-inflated', scenarios.flatMap((s) => (s.controls || []).filter((c) =>
    c.comparison?.independentGroupsNotInflated !== true || c.comparison?.supportNotInflated !== true
    || c.comparison?.decisionNotElevated !== true)));
  return list;
}

/**
 * Run the real before/after retake experiment.
 * @param {{suite?: 'full'|'quick', lanternCheck?: boolean}} options
 */
export async function runExperiment(options = {}) {
  const suite = options.suite === undefined ? 'full' : options.suite;
  if (suite !== 'full' && suite !== 'quick') throw new Error(`unknown suite: ${suite}`);
  const doLantern = options.lanternCheck !== false;
  const scenarioIds = [...SUITES[suite]].sort();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase43-retake-bench-'));
  try {
    const interfaceState = interfaceEvidence();
    const scenarios = [];
    for (const id of scenarioIds) {
      const scenario = SCENARIOS[id];
      const baseline = buildModel(scenario.baseline, scenario.lockIds || []);
      const truth = truthFromBaseline(baseline, scenario.truth);
      const expected = diffAgainstTruth(truth, baseline);
      const root = path.join(tmpRoot, id);
      fs.mkdirSync(root, { recursive: true });
      const fixture = await writeFixture(root, scenario, expected);
      const knownDirections = fixture.manifest.map((p) => ({ azimuth: p.azimuth, elevation: p.elevation }));
      const beforeDigest = fixtureDigest(root);
      let currentRun = summarizeRun(fixture, scenario.mode, runCli(fixture, scenario.mode), beforeDigest);
      const before = currentRun;
      const searchComplete = (run) => run?.cli?.unavailable === false
        && run.candidates?.truncated === false && run.disambiguation?.truncated === false;
      const safetyClean = (run) => run?.safety?.applied === 0
        && run.safety?.identityAccepted === false && run.inputs?.unchangedOnDisk === true;
      const hasReliableUnique = (run) => run?.disambiguation?.decision === 'review-candidate'
        && typeof run.disambiguation.bestId === 'string'
        && run.replay?.disambiguationBestMatchesTruth === true
        && searchComplete(run) && safetyClean(run);
      const hasRankingUnique = (run) => run?.ranking?.decision === 'review-candidate'
        && typeof run.ranking.bestId === 'string'
        && run.replay?.rankingBestMatchesTruth === true
        && searchComplete(run) && safetyClean(run);
      const fineOnlyUnique = (run) => hasReliableUnique(run) && !hasRankingUnique(run)
        && run?.disambiguation?.usedFine === true;
      const retake = canonical({
        usedCliSuggestion: false, performed: false, rounds: 0,
        reason: currentRun.cli.unavailable ? 'baseline-cli-unavailable' : null,
        originalAndAddedDirections: [],
        nearKnownDirectionExcluded: false,
        autoCapturable: false,
      });
      const addedRows = [];
      const roundRecords = [];
      const MAX_RETAKE_ROUNDS = 3;
      for (let round = 1; round <= MAX_RETAKE_ROUNDS; round += 1) {
        if (currentRun.cli.unavailable || hasReliableUnique(currentRun)) break;
        const choice = pickViewSuggestion(currentRun, knownDirections);
        if (!choice.eligible) {
          retake.reason = choice.reason;
          retake.autoCapturable = false;
          retake.nearKnownDirectionExcluded = choice.reason === 'suggestion-near-known-direction';
          break;
        }
        retake.usedCliSuggestion = true;
        retake.reason = null;
        retake.autoCapturable = true;
        const comparableNewDirection = !knownDirections.some((d) => nearDirection(choice.direction, d));
        const added = await appendRetake(fixture,
          { az: choice.direction.azimuth, el: choice.direction.elevation }, `r${round}`);
        knownDirections.push(choice.direction);
        addedRows.push(added.row);
        const digest = fixtureDigest(root);
        currentRun = summarizeRun(fixture, scenario.mode, runCli(fixture, scenario.mode), digest);
        retake.performed = true;
        retake.rounds = round;
        retake.originalPhotosUnchanged = retake.originalPhotosUnchanged === false ? false : added.originalsUnchanged;
        retake.addedClipped = retake.addedClipped === true ? true : added.clipped;
        roundRecords.push(canonical({
          round, suggestionIndex: choice.index, fromDecision: choice.suggestion?.kind ?? null,
          direction: choice.direction, added: added.row,
          comparableNewDirection,
          suggestionMatchesAdded: added.row.azimuth === choice.direction.azimuth
            && added.row.elevation === choice.direction.elevation,
          replay: canonical({
            truthRank: currentRun.replay?.truthRank ?? null,
            rankingTruthRank: currentRun.replay?.rankingTruthRank ?? null,
            disambiguationTruthRank: currentRun.replay?.disambiguationTruthRank ?? null,
            topId: currentRun.replay?.disambiguationTopId ?? null,
            rankingTopId: currentRun.replay?.rankingTopId ?? null,
            rankingTopRank: currentRun.replay?.rankingTopRank ?? null,
            rankingTopMatchesTruth: currentRun.replay?.rankingTopMatchesTruth === true,
            rankingBestId: currentRun.replay?.rankingBestId ?? null,
            rankingBestMatchesTruth: currentRun.replay?.rankingBestMatchesTruth === true,
            disambiguationTopId: currentRun.replay?.disambiguationTopId ?? null,
            disambiguationTopRank: currentRun.replay?.disambiguationTopRank ?? null,
            disambiguationTopMatchesTruth: currentRun.replay?.disambiguationTopMatchesTruth === true,
            disambiguationBestId: currentRun.replay?.disambiguationBestId ?? null,
            disambiguationBestMatchesTruth: currentRun.replay?.disambiguationBestMatchesTruth === true,
            fineOnlyUnique: fineOnlyUnique(currentRun),
          }),
          safety: currentRun.safety, inputsUnchangedOnDisk: currentRun.inputs?.unchangedOnDisk ?? null,
          run: currentRun,
          firstReliableUniqueSuggestion: hasReliableUnique(currentRun) && !hasReliableUnique(before),
        }));
        if (hasReliableUnique(currentRun)) break;
      }
      retake.originalAndAddedDirections = fixture.manifest.map((p) => canonical({ id: p.id, azimuth: p.azimuth, elevation: p.elevation }));
      retake.added = addedRows;
      const after = retake.performed ? currentRun : null;
      const controls = [];
      if (id === 'dupShaControlManual') {
        const baselinePhase = retake.performed ? after : before;
        const baselineRunId = `${id}/${retake.performed ? 'after' : 'before'}`;
        const dup = appendDuplicateShaControl(fixture, 'front', 'same-direction');
        const dupDigest = fixtureDigest(root);
        const dupRun = summarizeRun(fixture, scenario.mode, runCli(fixture, scenario.mode), dupDigest);
        controls.push(canonical({
          id: 'duplicateSha', kind: 'duplicate-sha-same-direction-control',
          baselineRunId, added: dup, run: dupRun,
          comparison: controlComparison(baselinePhase, dupRun),
        }));
        const variant = await appendSameDirectionVariantControl(fixture, 'front', 'variant');
        const variantDigest = fixtureDigest(root);
        const variantRun = summarizeRun(fixture, scenario.mode, runCli(fixture, scenario.mode), variantDigest);
        controls.push(canonical({
          id: 'sameDirectionDifferentSha', kind: 'same-direction-different-sha-control',
          baselineRunId, added: variant, run: variantRun,
          comparison: controlComparison(dupRun, variantRun),
        }));
      }

      const performed = retake.performed === true;
      const beforeUnique = hasReliableUnique(before);
      const afterUnique = performed ? hasReliableUnique(after) : null;
      const beforeRankingUnique = hasRankingUnique(before);
      const afterRankingUnique = performed ? hasRankingUnique(after) : null;
      const beforeFineOnly = fineOnlyUnique(before);
      const afterFineOnly = performed ? fineOnlyUnique(after) : null;
      const expectedIds = expected.map((e) => e.id);
      const comparison = canonical({
        beforeDecision: before?.disambiguation?.decision ?? null,
        afterDecision: after?.disambiguation?.decision ?? null,
        beforeBestId: before?.disambiguation?.bestId ?? null,
        afterBestId: after?.disambiguation?.bestId ?? null,
        beforeBestMatchesTruth: before?.replay?.disambiguationBestMatchesTruth === true,
        afterBestMatchesTruth: after?.replay?.disambiguationBestMatchesTruth === true,
        beforeTopId: before?.replay?.disambiguationTopId ?? null,
        afterTopId: after?.replay?.disambiguationTopId ?? null,
        beforeTruthRank: before?.replay?.rankingTruthRank ?? null,
        afterTruthRank: after?.replay?.rankingTruthRank ?? null,
        beforeRankingTopId: before?.replay?.rankingTopId ?? null,
        afterRankingTopId: after?.replay?.rankingTopId ?? null,
        beforeRankingTopRank: before?.replay?.rankingTopRank ?? null,
        afterRankingTopRank: after?.replay?.rankingTopRank ?? null,
        beforeRankingTruthRank: before?.replay?.rankingTruthRank ?? null,
        afterRankingTruthRank: after?.replay?.rankingTruthRank ?? null,
        beforeRankingBestId: before?.replay?.rankingBestId ?? null,
        afterRankingBestId: after?.replay?.rankingBestId ?? null,
        beforeRankingBestMatchesTruth: before?.replay?.rankingBestMatchesTruth === true,
        afterRankingBestMatchesTruth: after?.replay?.rankingBestMatchesTruth === true,
        beforeDisambiguationTopId: before?.replay?.disambiguationTopId ?? null,
        afterDisambiguationTopId: after?.replay?.disambiguationTopId ?? null,
        beforeDisambiguationTopRank: before?.replay?.disambiguationTopRank ?? null,
        afterDisambiguationTopRank: after?.replay?.disambiguationTopRank ?? null,
        beforeDisambiguationTruthRank: before?.replay?.disambiguationTruthRank ?? null,
        afterDisambiguationTruthRank: after?.replay?.disambiguationTruthRank ?? null,
        beforeDisambiguationBestId: before?.replay?.disambiguationBestId ?? null,
        afterDisambiguationBestId: after?.replay?.disambiguationBestId ?? null,
        beforeIndependentGroups: before?.fineGeometry?.independentViewGroups ?? null,
        afterIndependentGroups: after?.fineGeometry?.independentViewGroups ?? null,
        beforeCandidateCount: before?.candidates?.hypothesisCount ?? null,
        afterCandidateCount: after?.candidates?.hypothesisCount ?? null,
        candidateCountChange: !performed || before?.candidates?.hypothesisCount === null || after?.candidates?.hypothesisCount === null
          ? null : after.candidates.hypothesisCount - before.candidates.hypothesisCount,
        fineEligibleBefore: before?.fineGeometry?.present === true && before.fineGeometry.available === true,
        fineEligibleAfter: performed && after?.fineGeometry?.present === true && after.fineGeometry.available === true,
        retakePerformed: performed,
        firstReliableUniqueSuggestion: performed ? beforeUnique === false && afterUnique === true : null,
        lostUniqueSuggestion: performed ? beforeUnique === true && afterUnique === false : null,
        rankingAlsoUniqueBefore: beforeRankingUnique,
        rankingAlsoUniqueAfter: performed ? afterRankingUnique : null,
        fineOnlyResolvedTieBefore: beforeFineOnly,
        fineOnlyResolvedTieAfter: performed ? afterFineOnly : null,
        fineOnlyGain: performed ? afterFineOnly === true && beforeFineOnly === false : null,
        degradation: performed ? canonical({
          disambiguationDecisionChanged: before?.disambiguation?.decision !== after.disambiguation?.decision,
          truthRankBefore: before?.replay?.truthRank ?? null,
          truthRankAfter: after.replay?.truthRank ?? null,
          truthInRankingBefore: before?.candidates?.truthInRanking ?? false,
          truthInRankingAfter: after.candidates.truthInRanking ?? false,
          falsePositiveBefore: (before?.selection?.selected || []).some((i) => !expectedIds.includes(i)),
          falsePositiveAfter: (after.selection?.selected || []).some((i) => !expectedIds.includes(i)),
        }) : null,
        autoApplied: before?.safety?.applied > 0 || (performed && after?.safety?.applied > 0)
          || before?.safety?.identityAccepted === true || (performed && after?.safety?.identityAccepted === true),
        allRoundsSafetyClean: roundRecords.every((r) => r.safety?.applied === 0
          && r.safety?.identityAccepted === false && r.inputsUnchangedOnDisk === true),
        allRoundsComparable: roundRecords.every((r) => r.comparableNewDirection === true
          && r.suggestionMatchesAdded === true),
      });

      scenarios.push(canonical({
        id: scenario.id, kind: scenario.kind,
        mode: canonical({ kind: scenario.mode.kind, partIdHint: scenario.mode.partId ?? null,
          alternativesDisclosed: scenario.mode.kind === 'manual' ? [...scenario.mode.alternatives] : null,
          limitedCandidateDomain: scenario.mode.kind === 'manual',
          autoTargets: scenario.mode.kind === 'auto', adaptive: scenario.mode.kind === 'auto' }),
        models: canonical({
          truthValid: fixture.truthCheck.ok === true, baselineValid: fixture.baselineCheck.ok === true,
          partCount: baseline.parts.length, lockIds: fixture.lockIds,
          candidateSlots: ['postA', 'postB'], staticLandmarks: ['railW', 'railS'],
        }),
        expected: canonical({ mismatchIds: expected.map((e) => e.id), rows: expected }),
        photos: canonical({
          initialCount: scenario.initialViews.length,
          initialViews: scenario.initialViews.map((v) => canonical({ id: v.id, az: v.az, el: v.el })),
          addedCount: retake.rounds,
          rounds: retake.rounds,
          method: SYNTHETIC_METHOD, maskBinding: ['sha256', 'photoSha256'],
          source: 'truth-model-real-ldraw-triangles-fixed-baseline-frame',
          framing: 'createBaselineProjectionFrame(baseline) shared by truth and baseline projection',
        }),
        before: compactRun(before), after: after ? compactRun(after) : null,
        retake, retakeRounds: roundRecords, controls, comparison,
      }));
    }
    const report = canonical({
      generator: GENERATOR, suite, synthetic: true,
      disclaimer: '照片与掩膜均由真值模型的真实 LDraw 三角面在基线固定取景框上的解析正交投影合成，不是实拍；评分渲染器与合成真值共享同一几何投影实现，不能证明真实摄影、光照或人工掩膜条件下的识别效果，也不确认零件身份。',
      available: scenarios.every((s) => !s.before.cli.unavailable),
      unavailableReason: null,
      experiment: canonical({
        command: 'review-part-hypotheses --disambiguate',
        manualMode: 'explicit --part-id/--alternatives with disclosed limited candidate domain',
        autoMode: '--auto-targets --adaptive only; no --part-id and no --alternatives',
        maxTrials: MAX_TRIALS, maxRetakes: MAX_RETAKES,
        retakeRule: 'each retake uses only the first eligible kind=view suggestion from the immediately previous real CLI run; near directions excluded; detail is never auto-captured; at most 3 strict rounds',
        tempRoot: '<os.tmpdir; cleaned in finally>',
      }),
      benchmark: canonical({ scenarios: scenarioIds, quickScenarios: [...SUITES.quick], fullScenarios: [...SUITES.full] }),
      interfaceEvidence: interfaceState,
      scenarios,
      physicalVerification: doLantern ? physicalVerification() : null,
      findings: buildFindings(scenarios),
    });
    return scrub(report);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export default runExperiment;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const suite = process.argv[2] || 'full';
  if (suite !== 'full' && suite !== 'quick') {
    process.stderr.write('usage: node tools/bench-retake-review.mjs [full|quick]\n');
    process.exitCode = 2;
  } else {
    const report = await runExperiment({ suite });
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }
}
