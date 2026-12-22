/**
 * Phase 46 F — independent synthetic end-to-end benchmark for the real read-only
 * `review-structure` CLI (`cli/brickkit.mjs`), comparing the default mode with
 * `--extended` on the same fixture bytes, part-number domain constraints and
 * trial budget.
 *
 * Only this file, `test/phase46-bench.test.mjs` and `.tmp/orca46/F/` are added
 * by this task.  No production module, existing test, existing benchmark, dist,
 * real photo, user file, formal holdout or ledger is touched.  Nothing is
 * uploaded; no model is called; no sub-agent is started.
 *
 * Experimental protocol
 * ---------------------
 *  · Every scenario builds a baseline model and a hidden truth model with the
 *    real builder (`createBuilder`) and checks both with production `recompute`
 *    + strict `validate(..., STRICT_OPTS)`.
 *  · Photos and masks are NOT real photography: the hidden truth model's real
 *    LDraw fine triangles (`createFineGeometryProvider` + `rasterizeFineView`)
 *    are projected inside the production fixed baseline framing
 *    (`createBaselineProjectionFrame(baseline, catalog, {az, el, w, h,
 *    pad: REGISTER_PAD})`).  The CLI only receives the baseline model, the
 *    photos manifest and the photo bytes — never the truth model, truth colors
 *    or any hidden answer.  Truth is used only to render the synthetic images
 *    and to evaluate the returned hypotheses independently.
 *  · For every scenario the real CLI is run twice against the SAME fixture
 *    directory: once with the original arguments (default mode) and once with
 *    the exact same arguments plus `--extended`.  The fixture directory digest,
 *    model SHA-256 and photo/mask dual SHA bindings are verified before, between
 *    and after both runs.
 *  · Every returned hypothesis is independently replayed with production
 *    `recompute` + strict `validate` + snap/connector/endpoint audit and matched
 *    one-to-one against the hidden truth model (duplicate parts never reused).
 *  · `--extended` camera and colour diagnostics are evaluated against independent
 *    production projections (retake directions, indistinguishable/low-difference
 *    pairs, clipping border pixels and off-canvas projections).  The benchmark
 *    never trusts the diagnostic's own claim without re-projecting it.
 *  · Misses, misrecommendations, ambiguity, truncation and zero-budget runs are
 *    reported as observed; nothing is hidden and no threshold is relaxed.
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
  recompute,
  partConnectors,
  connectorPairMatches,
  partBoxes,
} from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { createBaselineProjectionFrame } from '../src/core/repair/visibility.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView } from '../src/core/photos/fine-part-raster.js';
import { REGISTER_PAD, buildWarpTransformStep } from '../src/core/photos/register-views.js';
import { FRAME_LONG_EDGE } from '../src/core/photos/localize-parts.js';
import { snapPart } from '../src/core/connectors/matching.js';
import { boxesSignature, connectorsSignature } from '../src/core/repair/group-geometry.js';
import { directionAngleDeg, viewDirection, isNearDirection } from '../src/core/photos/disambiguation-view-input.js';
import { DISAMBIGUATION_VIEW_GRID } from '../src/core/photos/disambiguation-view-geometry.js';
import { STRUCTURE_CAMERA_LIMITS } from '../src/core/photos/structure-camera.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-review-structure/1';
const GENERATOR = 'phase46-structure-extended-bench/1';
const SYNTHETIC_METHOD = 'synthetic truth-model LDraw fine triangle projection (not real photography)';
const MIN_PAIR_DIFF = STRUCTURE_CAMERA_LIMITS.minPairDiffPixels;
const PHOTO_FG_RGB = Object.freeze([40, 120, 220]);
const PHOTO_BG_RGB = Object.freeze([245, 245, 245]);
const VARIANT_BG_RGB = Object.freeze([236, 236, 234]);
const V4_8 = Object.freeze([
  { id: 'v0', az: 0, el: 8 },
  { id: 'v1', az: 90, el: 8 },
  { id: 'v2', az: 180, el: 8 },
  { id: 'v3', az: 270, el: 8 },
]);
const V4_20 = Object.freeze([
  { id: 'v0', az: 0, el: 20 },
  { id: 'v1', az: 90, el: 20 },
  { id: 'v2', az: 180, el: 20 },
  { id: 'v3', az: 270, el: 20 },
]);
const DUP_0_180 = Object.freeze([
  { id: 'v0', az: 0, el: 8 },
  { id: 'v1', az: 0, el: 8, bg: VARIANT_BG_RGB },
  { id: 'v2', az: 180, el: 8 },
  { id: 'v3', az: 180, el: 8, bg: VARIANT_BG_RGB },
]);
const DUP_0_180_20 = Object.freeze([
  { id: 'v0', az: 0, el: 20 },
  { id: 'v1', az: 0, el: 20, bg: VARIANT_BG_RGB },
  { id: 'v2', az: 180, el: 20 },
  { id: 'v3', az: 180, el: 20, bg: VARIANT_BG_RGB },
]);

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = Object.freeze({
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
});

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const isObj = isRecord;
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : v);
const r6 = (v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v);
const intOrNull = (v) => (Number.isInteger(v) ? v : null);
const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const palRgb = (id) => hexRgb(catalog.colors[String(id)].hex);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort(byString).map((k) => [k, canonical(value[k])]));
  }
  return value;
}
const stableJson = (v) => JSON.stringify(canonical(v));

function compactText(value, max = 200) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function scrubText(value) {
  if (typeof value !== 'string') return value;
  let out = value.split(ROOT).join('<repo>').split(os.tmpdir()).join('<tmp>');
  out = out.replace(/[A-Za-z]:[\\/][^\s"'<>，。；：、]+/g, '<path>');
  out = out.replace(/(?<![\w.])[\\/][^\s"'<>，。；：、]+\/[^\s"'<>，。；：、]+/g, '<path>');
  out = out.replace(/brickkit-phase46-ext-bench-[A-Za-z0-9_-]+/g, '<fixture>');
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

/* ─────────────────────────── fixture models ─────────────────────────── */

function makeModel(name, puts) {
  const b = createBuilder({ catalog, meta: { name, front: '+z' } });
  for (const [part, color, opts] of puts) {
    const placed = b.add(part, color, opts);
    if (!placed || placed.id !== opts.id) throw new Error(`benchmark fixture ${name}: builder add ${opts.id} failed`);
  }
  const model = b.model();
  recompute(model, catalog);
  const check = validate(model, catalog, STRICT_OPTS);
  if (!check || check.ok !== true || (Array.isArray(check.errors) && check.errors.length > 0)) {
    throw new Error(`benchmark fixture ${name} is not strict-valid: ${stableJson((check && check.errors) || [])}`);
  }
  return model;
}

const MODEL_BUILDERS = Object.freeze({
  colorBase: () => makeModel('f-color-base', [
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
  ]),
  colorTruth: () => makeModel('f-color-truth', [
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
    ['3005', 2, { id: 'new', on: 'deck', stud: 10, step: 3 }],
  ]),
  colorDeckBase: () => makeModel('f-cdeck-base', [
    ['3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 }],
    ['3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 }],
    ['3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 }],
  ]),
  colorDeckTruth: () => makeModel('f-cdeck-truth', [
    ['3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 }],
    ['3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 }],
    ['3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 }],
    ['3004', 2, { id: 'new', on: 'deck', stud: 24, step: 2 }],
  ]),
  base3795: () => makeModel('f-3795-base', [
    ['3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3003', 5, { id: 'left', on: 'deck', stud: 0, step: 2 }],
  ]),
  truthTile2x2: () => makeModel('f-tile2x2-truth', [
    ['3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3003', 5, { id: 'left', on: 'deck', stud: 0, step: 2 }],
    ['3068b', 4, { id: 't0', on: 'deck', stud: 20, step: 2 }],
  ]),
  truth3795Clip: () => makeModel('f-3795clip-truth', [
    ['3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3003', 5, { id: 'left', on: 'deck', stud: 0, step: 2 }],
    ['3795', 1, { id: 't0', on: 'deck', stud: 20, step: 2 }],
  ]),
  r22Base: () => makeModel('f-r22-base', [
    ['3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 }],
    ['3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 }],
    ['3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 }],
    ['3005', 4, { id: 'x0', on: 'deck', stud: 24, step: 2 }],
    ['3005', 4, { id: 'x1', on: 'deck', stud: 25, step: 2 }],
  ]),
  r22Truth: () => makeModel('f-r22-truth', [
    ['3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 }],
    ['3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 }],
    ['3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 }],
    ['3005', 4, { id: 't0', on: 'deck', stud: 28, step: 2 }],
    ['3005', 4, { id: 't1', on: 'deck', stud: 29, step: 2 }],
  ]),
  eRemoveBase: () => makeModel('f-eremove-base', [
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'x', on: 'deck', stud: 14, step: 2 }],
  ]),
  eRemoveTruth: () => makeModel('f-eremove-truth', [
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
  ]),
});

const buildModel = (name) => {
  const fn = MODEL_BUILDERS[name];
  if (!fn) throw new Error(`benchmark fixture: unknown model ${name}`);
  return fn();
};

const compactPart = (p) => ({
  id: p.id, part: p.part, color: p.color, at: Array.isArray(p.at) ? p.at.map(r6) : null,
  rot: p.rot ?? 0, up: p.up ?? '+y', snot: p.snot ?? 0, snap: p.snap ?? null,
});

function truthDelta(baseline, truth) {
  const baseIds = new Set(baseline.parts.map((p) => p.id));
  const truthIds = new Set(truth.parts.map((p) => p.id));
  return canonical({
    truthRemovedIds: baseline.parts.filter((p) => !truthIds.has(p.id)).map((p) => p.id).sort(byString),
    truthAdded: truth.parts.filter((p) => !baseIds.has(p.id)).map(compactPart),
  });
}

/* ─────────────────────────── synthetic photo + mask rendering ─────────────────────────── */

function fineItems(model) {
  const provider = createFineGeometryProvider(catalog);
  const items = [];
  for (const p of model.parts) {
    const def = catalog.parts[p.part];
    if (!def || def.occupies === false) continue;
    const wt = provider.worldTrianglesFor(p);
    if (!wt || !wt.triangles) throw new Error(`truth part ${p.id}/${p.part} has no real LDraw fine geometry`);
    items.push({ id: p.id, triangles: wt.triangles });
  }
  return items;
}

async function renderSyntheticView(baseline, truthItems, colorById, view, opts) {
  const { size, colorMode, colorOverrides } = opts;
  const frame = createBaselineProjectionFrame(baseline, catalog, {
    az: view.az, el: view.el, w: size, h: size, pad: REGISTER_PAD,
  });
  const fine = rasterizeFineView(truthItems, frame, { allowExpand: true });
  if (!fine || fine.degenerate === true) throw new Error(`synthetic view ${view.id} failed`);
  const bg = view.bg || PHOTO_BG_RGB;
  const rawPhoto = Buffer.alloc(size * size * 4);
  const rawMask = Buffer.alloc(size * size * 4);
  const bits = new Uint8Array(size * size);
  let fg = 0;
  let borderPixels = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const p = y * size + x;
      let rgb = bg;
      let on = false;
      const lx = x - fine.offX;
      const ly = y - fine.offY;
      if (lx >= 0 && lx < fine.rw && ly >= 0 && ly < fine.rh) {
        const rp = ly * fine.rw + lx;
        if (fine.mask[rp]) {
          on = true;
          bits[p] = 1;
          fg += 1;
          if (x === 0 || y === 0 || x === size - 1 || y === size - 1) borderPixels += 1;
          if (colorMode === 'flat') {
            rgb = PHOTO_FG_RGB;
          } else if (colorMode === 'gray') {
            rgb = [150, 150, 150];
          } else {
            const owner = fine.owners[rp];
            const id = owner >= 0 ? fine.ids[owner] : null;
            const override = colorOverrides[view.id] && id ? colorOverrides[view.id][id] : null;
            const base = override || (id && colorById.get(id)) || [27, 42, 52];
            const d = ((p * 37) % 7) - 3;
            rgb = base.map((v) => Math.max(0, Math.min(255, v + d)));
          }
        }
      }
      rawPhoto[p * 4] = rgb[0]; rawPhoto[p * 4 + 1] = rgb[1]; rawPhoto[p * 4 + 2] = rgb[2]; rawPhoto[p * 4 + 3] = 255;
      const mv = on ? 255 : 0;
      rawMask[p * 4] = mv; rawMask[p * 4 + 1] = mv; rawMask[p * 4 + 2] = mv; rawMask[p * 4 + 3] = 255;
    }
  }
  let offCanvasTruth = 0;
  for (let ly = 0; ly < fine.rh; ly += 1) {
    for (let lx = 0; lx < fine.rw; lx += 1) {
      if (!fine.mask[ly * fine.rw + lx]) continue;
      const x = lx + fine.offX;
      const y = ly + fine.offY;
      if (x < 0 || y < 0 || x >= size || y >= size) offCanvasTruth += 1;
    }
  }
  if (fg <= 0 || fg >= size * size) throw new Error(`synthetic view ${view.id} foreground is empty or full-frame`);
  const photo = await sharp(rawPhoto, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
  const mask = await sharp(rawMask, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
  return { photo, mask, bits, fgPixels: fg, borderPixels, offCanvasTruth, maskSha256: sha256Hex(mask), photoSha256: sha256Hex(photo) };
}

async function writeFixture(root, scene) {
  const baseline = buildModel(scene.baselineModel);
  const truth = buildModel(scene.truthModel);
  recompute(baseline, catalog);
  recompute(truth, catalog);
  const truthItems = fineItems(truth);
  const colorById = new Map(truth.parts.map((p) => [p.id, palRgb(p.color)]));
  const photosDir = path.join(root, 'photos');
  const masksDir = path.join(photosDir, 'masks');
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];
  const rendered = new Map();
  const viewStats = [];
  for (const view of scene.views) {
    const r = await renderSyntheticView(baseline, truthItems, colorById, view, {
      size: scene.size, colorMode: scene.colorMode, colorOverrides: scene.colorOverrides || {},
    });
    rendered.set(view.id, { view, ...r });
    const photoFile = `${view.id}.png`;
    const maskRel = `masks/${view.id}.png`;
    fs.writeFileSync(path.join(photosDir, photoFile), r.photo);
    fs.writeFileSync(path.join(photosDir, maskRel), r.mask);
    const entry = {
      id: view.id, file: photoFile, kind: 'exterior', azimuth: view.az, elevation: view.el,
      width: scene.size, height: scene.size, sha256: r.photoSha256,
      foregroundMask: {
        file: maskRel, photoSha256: r.photoSha256, sha256: r.maskSha256,
        method: SYNTHETIC_METHOD, reviewed: true,
        note: 'synthetic truth-model LDraw fine-triangle projection at fixed baseline frame; not real photography',
      },
    };
    if (scene.declaredRoll !== null && scene.declaredRoll !== undefined) entry.roll = scene.declaredRoll;
    manifest.push(entry);
    viewStats.push({
      id: view.id, az: view.az, el: view.el, bg: view.bg || null,
      fgPixels: r.fgPixels, borderPixels: r.borderPixels, offCanvasTruth: r.offCanvasTruth,
      photoSha256: r.photoSha256, maskSha256: r.maskSha256,
    });
  }
  const modelFile = path.join(root, 'model.brick.json');
  const photosFile = path.join(root, 'photos.json');
  fs.writeFileSync(modelFile, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
  fs.writeFileSync(photosFile, `${JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos: manifest }, null, 2)}\n`, 'utf8');

  const bindings = [];
  let bindingOk = true;
  for (const row of manifest) {
    const photoPath = path.join(photosDir, row.file);
    const maskPath = path.join(photosDir, row.foregroundMask.file);
    const actualPhoto = sha256Hex(fs.readFileSync(photoPath));
    const actualMask = sha256Hex(fs.readFileSync(maskPath));
    const rowOk = actualPhoto === row.sha256 && actualMask === row.foregroundMask.sha256
      && row.foregroundMask.photoSha256 === actualPhoto;
    if (!rowOk) bindingOk = false;
    bindings.push({
      id: row.id, sha256: actualPhoto, maskSha256: actualMask,
      photoShaMatchesFile: actualPhoto === row.sha256,
      maskShaMatchesFile: actualMask === row.foregroundMask.sha256,
      maskPhotoShaMatchesPhoto: row.foregroundMask.photoSha256 === actualPhoto,
    });
  }
  // Duplicate-direction control: same declared direction, different photo bytes
  // (background only), identical mask/foreground geometry.
  const directionControls = [];
  for (let i = 0; i < viewStats.length; i += 1) {
    for (let j = i + 1; j < viewStats.length; j += 1) {
      const a = viewStats[i];
      const b = viewStats[j];
      if (a.az !== b.az || a.el !== b.el) continue;
      let bitsEqual = true;
      const ra = rendered.get(a.id);
      const rb = rendered.get(b.id);
      for (let k = 0; bitsEqual && k < ra.bits.length; k += 1) if (ra.bits[k] !== rb.bits[k]) bitsEqual = false;
      directionControls.push(canonical({
        kind: 'same-direction-control',
        baseId: a.id, variantId: b.id,
        declaredDirectionPreserved: true,
        maskShaEqual: a.maskSha256 === b.maskSha256,
        foregroundGeometryIdentical: bitsEqual,
        photoShaDiffers: a.photoSha256 !== b.photoSha256,
        backgroundPixelsChanged: scene.size * scene.size - a.fgPixels,
      }));
    }
  }
  return {
    modelFile, photosFile, photosDir, manifest, bindings, bindingOk, viewStats,
    photos: {
      count: manifest.length,
      views: viewStats.map((v) => canonical({ id: v.id, az: v.az, el: v.el, fgPixels: v.fgPixels, borderPixels: v.borderPixels, offCanvasTruth: v.offCanvasTruth })),
      size: { w: scene.size, h: scene.size },
      colorMode: scene.colorMode,
      declaredRoll: scene.declaredRoll === undefined ? null : scene.declaredRoll,
      shaBindings: bindings,
      bindingOk,
      directionControls,
      projection: 'truth hidden model real LDraw fine triangles (createFineGeometryProvider + rasterizeFineView)',
      framing: 'createBaselineProjectionFrame(baseline, catalog, {az, el, w, h, pad:REGISTER_PAD})',
      synthetic: true,
      notRealPhotography: true,
      photoAppearance: scene.colorMode === 'color'
        ? 'synthetic per-truth-part palette colours with deterministic small texture noise (not real appearance)'
        : (scene.colorMode === 'gray'
          ? 'synthetic uniform gray foreground placeholder (single-colour silhouette)'
          : 'flat synthetic silhouette colour (not real appearance)'),
    },
  };
}

function walkFiles(dir) {
  const rows = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => byString(a.name, b.name))) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      if (entry.isDirectory()) { rows.push(`${rel}/`); walk(full); } else rows.push(`${rel}@${sha256Hex(fs.readFileSync(full))}`);
    }
  };
  walk(dir);
  return rows.sort(byString);
}
const directoryDigest = (dir) => sha256Hex(Buffer.from(walkFiles(dir).join('\n'), 'utf8'));

/* ─────────────────────────── CLI execution + report introspection ─────────────────────────── */

function flagsFromArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    out.push(args[i]);
    if (args[i] === '--mode' || args[i] === '--max-trials' || args[i] === '--part-numbers') {
      out.push(args[i + 1]);
      i += 1;
    }
  }
  return out;
}
function flagValueOf(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function runCli(fixture, cliArgs) {
  const args = ['review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir, ...cliArgs];
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 300000, maxBuffer: 128 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  let parseOk = false;
  try { json = JSON.parse((res.stdout || '').trim()); parseOk = true; } catch { json = null; }
  return {
    status: res.status, signal: res.signal ?? null, parseOk, json,
    stderr: compactText(res.stderr || '', 240),
    stdoutSample: parseOk ? null : compactText(res.stdout || '', 240),
  };
}

const issueOf = (row, max = 200) => canonical({
  code: compactText(isRecord(row) ? row.code : '', 80),
  msg: compactText(isRecord(row) ? (row.msg || row.error || '') : '', max),
  partId: isRecord(row) && typeof row.partId === 'string' ? row.partId : undefined,
});
const summarizeIssues = (rows, limit = 8) => (Array.isArray(rows) ? rows : []).slice(0, limit).map((r) => issueOf(r));
const countIssues = (rows) => (Array.isArray(rows) ? rows.length : 0);

const FORBIDDEN_KEYS = new Set([
  'owners', 'rgba', 'mask', 'maskDir', 'photoFile', 'photoSha256', 'file', 'files',
  'path', 'paths', 'dir', 'buffer', 'buffers', 'raw', 'bytes', 'frames', 'frame',
  'registration', 'contexts', 'tmp', 'temp', 'snapshot', 'edits', 'patch',
  'timestamp', 'time', 'date', 'startedAt', 'finishedAt', 'durationMs', 'model',
]);

function auditReportLeak(value, tmpRoot, bad, depth = 0, seen = new Set()) {
  if (depth > 14 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (value.includes(tmpRoot) || value.includes(ROOT)) bad.push({ code: 'path-leak', msg: 'report contains temp/repo absolute path' });
    else if (/[A-Za-z]:[\\/][^\s"'<>，。；：、]+/.test(value) || /(?:^|[\s"'])\/(?:home|tmp|var|Users|d|mnt)\//.test(value)) {
      bad.push({ code: 'path-leak', msg: `report contains path-like string: ${compactText(value, 60)}` });
    }
    return;
  }
  if (typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    bad.push({ code: 'buffer-leak', msg: 'report contains binary buffer' });
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) auditReportLeak(item, tmpRoot, bad, depth + 1, seen);
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key) && item !== null && item !== undefined) {
      if (Array.isArray(item) || typeof item === 'object' || typeof item === 'string') {
        bad.push({ code: 'forbidden-field', msg: `report contains forbidden field ${key}` });
      }
    }
    auditReportLeak(item, tmpRoot, bad, depth + 1, seen);
  }
}

function safeScope(obj) {
  if (!isRecord(obj)) return null;
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => typeof v === 'boolean' || Number.isInteger(v)));
}

function extractEvidenceStats(stageEvidence) {
  const ev = isRecord(stageEvidence) ? stageEvidence : null;
  if (!ev) return null;
  const omittedVals = isRecord(ev.omitted) && isRecord(ev.omitted.values) ? ev.omitted.values : {};
  const residualVals = isRecord(ev.residual) && isRecord(ev.residual.values) ? ev.residual.values : {};
  const fineVals = isRecord(ev.fineBaseline) && isRecord(ev.fineBaseline.values) ? ev.fineBaseline.values : {};
  return canonical({
    truncated: ev.truncated === true,
    usableViews: intOrNull(ev.usableViews),
    unusableViews: intOrNull(ev.unusableViews),
    independentViewGroups: intOrNull(ev.independentViewGroups),
    duplicateShaViews: intOrNull(ev.duplicateShaViews),
    engine: typeof ev.engine === 'string' ? ev.engine : null,
    fineGeometryAvailable: typeof ev.fineGeometryAvailable === 'boolean' ? ev.fineGeometryAvailable : null,
    fineBaselineExplainsAll: fineVals.explainsAllSilhouettes === true,
    residual: {
      missingComponents: intOrNull(residualVals.missingComponents),
      missingPixels: intOrNull(residualVals.missingPixels),
      surplusComponents: intOrNull(residualVals.surplusComponents),
      surplusPixels: intOrNull(residualVals.surplusPixels),
      noisePixels: intOrNull(residualVals.noisePixels),
    },
    anchors: intOrNull(ev.anchors),
    groups: intOrNull(ev.groups),
    suspects: intOrNull(ev.suspects),
    removeIds: intOrNull(ev.removeIds),
    omitted: {
      anchorCandidates: intOrNull(omittedVals.anchorCandidates),
      probeTrials: intOrNull(omittedVals.probeTrials),
      anchors: intOrNull(omittedVals.anchors),
      removeIds: intOrNull(omittedVals.removeIds),
      groups: intOrNull(omittedVals.groups),
    },
  });
}

function extractSolverStats(stageSolver) {
  const sv = isRecord(stageSolver) ? stageSolver : {};
  const trials = isRecord(sv.trials) && isRecord(sv.trials.values) ? sv.trials.values : (isRecord(sv.trials) ? sv.trials : {});
  const counts = isRecord(sv.counts) ? sv.counts : {};
  const enumeration = isRecord(sv.enumeration) && isRecord(sv.enumeration.values) ? sv.enumeration.values : {};
  const pickEnum = (key) => {
    if (typeof counts[key] === 'boolean' || Number.isInteger(counts[key])) return counts[key];
    if (typeof enumeration[key] === 'boolean' || Number.isInteger(enumeration[key])) return enumeration[key];
    return null;
  };
  const dom = isRecord(sv.domain) ? sv.domain : {};
  const ext = isRecord(sv.extended) && isRecord(sv.extended.values) ? sv.extended.values : {};
  return canonical({
    mode: typeof sv.mode === 'string' ? sv.mode : null,
    skipped: sv.skipped === true,
    skipReason: typeof sv.reason === 'string' ? sv.reason : null,
    evaluated: intOrNull(sv.evaluated),
    budget: intOrNull(sv.budget) ?? intOrNull(trials.budget),
    feasible: intOrNull(sv.feasible),
    rejected: intOrNull(sv.rejected),
    remaining: intOrNull(sv.remaining),
    truncated: sv.truncated === true,
    trialsTruncated: typeof trials.truncated === 'boolean' ? trials.truncated : null,
    reasons: Array.isArray(sv.reasons) ? sv.reasons.filter((r) => typeof r === 'string').slice(0, 16) : [],
    hypotheses: intOrNull(sv.hypotheses),
    rejectedByCode: isRecord(sv.rejectedByCode) ? sv.rejectedByCode : {},
    domain: {
      source: typeof dom.source === 'string' ? dom.source : null,
      family: typeof dom.family === 'string' ? dom.family : null,
      count: intOrNull(dom.count),
      partNumberCount: intOrNull(dom.partNumberCount),
      catalogPartCount: intOrNull(dom.catalogPartCount),
      requested: intOrNull(dom.requested),
      omittedByScope: intOrNull(dom.omittedByScope),
      omittedByCap: intOrNull(dom.omittedByCap),
      unknownCount: intOrNull(dom.unknownCount),
      unsupportedCount: intOrNull(dom.unsupportedCount),
      used: typeof dom.used === 'boolean' ? dom.used : null,
      exhaustive: typeof dom.exhaustive === 'boolean' ? dom.exhaustive : null,
    },
    enumeration: {
      cap: intOrNull(pickEnum('cap')),
      probes: intOrNull(pickEnum('probes')),
      probeLimit: intOrNull(pickEnum('probeLimit')),
      generated: intOrNull(pickEnum('generated')),
      deduped: intOrNull(pickEnum('deduped')),
      attemptRejects: intOrNull(pickEnum('attemptRejects')),
      siteRejects: intOrNull(pickEnum('siteRejects')),
      kept: intOrNull(pickEnum('kept')),
      truncated: pickEnum('truncated') === true,
    },
    extended: Object.keys(ext).length ? canonical({
      enabled: ext.enabled === true,
      version: intOrNull(ext.version),
      registeredContexts: intOrNull(ext.registeredContexts),
      domainCount: intOrNull(ext.domainCount),
      domainExhaustive: typeof ext.domainExhaustive === 'boolean' ? ext.domainExhaustive : null,
      outsideLegacyFamily: intOrNull(ext.outsideLegacyFamily),
      modesEvaluated: intOrNull(ext.modesEvaluated),
      groupsEvaluated: intOrNull(ext.groupsEvaluated),
      physicalDuplicatesRemoved: intOrNull(ext.physicalDuplicatesRemoved),
      noOpPrefiltered: intOrNull(ext.noOpPrefiltered),
    }) : null,
  });
}

/* ─────────────────────────── independent candidate replay / audit ─────────────────────────── */

const roundAt = (at) => (Array.isArray(at) ? at.map(r6) : at);
const normRot = (rot) => { const n = Number(rot ?? 0); return Number.isFinite(n) ? ((n % 360) + 360) % 360 : 0; };
const poseCore = (part) => ({
  part: part.part,
  at: roundAt(part.at),
  up: typeof part.up === 'string' ? part.up : '+y',
  rot: normRot(part.rot ?? 0),
  snot: Number.isFinite(Number(part.snot)) ? Number(part.snot) : 0,
});
function snapCore(part, mapId) {
  const s = part?.snap;
  if (!isRecord(s)) return null;
  const out = { on: mapId(s.on), stud: Number.isInteger(s.stud) ? s.stud : 0, receptor: Number.isInteger(s.receptor) ? s.receptor : 0 };
  if (s.under === true) out.under = true;
  return out;
}
const normalizedPose = (part, mapId = (x) => x) => ({ ...poseCore(part), snap: snapCore(part, mapId) });
const identityMap = (id) => id;

function geomKeyOf(part) {
  const def = catalog.parts[part.part];
  if (!def) return null;
  let boxes;
  let conn;
  try { boxes = partBoxes(part, def); conn = partConnectors(part, def); } catch { return null; }
  return stableJson({ part: part.part, boxes: boxesSignature(boxes), connectors: connectorsSignature(conn) });
}

const connectorDesc = (c) => [
  String(c?.kind ?? ''), String(c?.dir ?? ''), String(c?.axis ?? ''),
  r4(c?.pos?.[0] ?? 0), r4(c?.pos?.[1] ?? 0), r4(c?.pos?.[2] ?? 0),
].join('~');

function endpointRows(parts, mapId = identityMap) {
  const rows = [];
  const connections = new Map();
  for (const p of parts) {
    const def = catalog.parts[p.part];
    if (!def) continue;
    try { connections.set(p.id, partConnectors(p, def)); } catch { /* unresolved geometry -> no endpoints */ }
  }
  const list = parts.filter((p) => connections.has(p.id));
  for (const a of list) {
    for (const b of list) {
      if (a.id === b.id) continue;
      const ca = connections.get(a.id);
      const cb = connections.get(b.id);
      const studs = Array.isArray(ca.studs) ? ca.studs : [];
      const receptors = Array.isArray(cb.receptors) ? cb.receptors : [];
      for (const s of studs) {
        for (const r of receptors) {
          if (!connectorPairMatches(s, r)) continue;
          rows.push(JSON.stringify([mapId(a.id), mapId(b.id), connectorDesc(s), connectorDesc(r)]));
        }
      }
    }
  }
  return rows.sort(byString);
}

function compareEndpointMultisets(truthRows, candidateRows) {
  const countRows = (arr) => {
    const m = new Map();
    for (const k of arr) m.set(k, (m.get(k) || 0) + 1);
    return m;
  };
  const t = countRows(truthRows);
  const c = countRows(candidateRows);
  const keys = new Set([...t.keys(), ...c.keys()]);
  let missing = 0;
  let extra = 0;
  let matched = 0;
  const errorKeys = [];
  for (const k of keys) {
    const a = t.get(k) || 0;
    const b = c.get(k) || 0;
    matched += Math.min(a, b);
    if (a > b) { missing += a - b; if (errorKeys.length < 6) errorKeys.push(k); }
    if (b > a) { extra += b - a; if (errorKeys.length < 6) errorKeys.push(k); }
  }
  return { truthPairCount: truthRows.length, candidatePairCount: candidateRows.length, matchedPairs: matched, missingCount: missing, extraCount: extra, errorKeys };
}

function matchInstances(truthParts, candidateParts) {
  const truthBy = new Map();
  const candBy = new Map();
  const missingKeyTruth = [];
  const missingKeyCand = [];
  for (const p of truthParts) {
    const key = geomKeyOf(p);
    if (key === null) { missingKeyTruth.push(p.id); continue; }
    if (!truthBy.has(key)) truthBy.set(key, []);
    truthBy.get(key).push(p);
  }
  for (const p of candidateParts) {
    const key = geomKeyOf(p);
    if (key === null) { missingKeyCand.push(p.id); continue; }
    if (!candBy.has(key)) candBy.set(key, []);
    candBy.get(key).push(p);
  }
  const keys = new Set([...truthBy.keys(), ...candBy.keys()]);
  const pairs = [];
  const cToT = new Map();
  const tToC = new Map();
  let unmatchedTruth = 0;
  let unmatchedCandidate = 0;
  for (const key of [...keys].sort(byString)) {
    const ts = (truthBy.get(key) || []).slice().sort((a, b) => byString(a.id, b.id));
    const cs = (candBy.get(key) || []).slice().sort((a, b) => byString(a.id, b.id));
    const n = Math.min(ts.length, cs.length);
    for (let i = 0; i < n; i += 1) {
      pairs.push({ truth: ts[i], candidate: cs[i] });
      cToT.set(cs[i].id, ts[i].id);
      tToC.set(ts[i].id, cs[i].id);
    }
    if (ts.length > n) unmatchedTruth += ts.length - n;
    if (cs.length > n) unmatchedCandidate += cs.length - n;
  }
  return {
    pairs, cToT, tToC, unmatchedTruth, unmatchedCandidate,
    samePhysicalMultiset: unmatchedTruth === 0 && unmatchedCandidate === 0
      && missingKeyTruth.length === 0 && missingKeyCand.length === 0,
  };
}

function fullUntouchedComparable(part) {
  return canonical({
    ...poseCore(part),
    color: part.color,
    step: part.step ?? null,
    snap: snapCore(part, identityMap),
  });
}

function auditHypothesis(baseline, truth, hypothesis) {
  const replayIssues = [];
  const id = hypothesis.id;
  const removed = Array.isArray(hypothesis.removeIds) ? [...hypothesis.removeIds] : [];
  const added = Array.isArray(hypothesis.addParts) ? hypothesis.addParts : [];
  const removedSet = new Set(removed);
  const model = structuredClone(baseline);
  const baseIds = new Set(baseline.parts.map((p) => p.id));
  const remaining = model.parts.filter((p) => !removedSet.has(p.id));
  if (remaining.length !== baseline.parts.length - removedSet.size) {
    replayIssues.push({ code: 'remove-id-missing', msg: 'hypothesis removeIds targets a missing instance' });
  }
  const keptIds = new Set(remaining.map((p) => p.id));
  const addedIds = new Set();
  let duplicateAddedId = false;
  let reusedBaselineId = false;
  for (const add of added) {
    if (!isObj(add) || typeof add.id !== 'string') { replayIssues.push({ code: 'added-part-invalid', msg: 'added part lacks id' }); continue; }
    if (addedIds.has(add.id)) { duplicateAddedId = true; replayIssues.push({ code: 'added-id-duplicate', msg: 'duplicate added instance id' }); }
    if (keptIds.has(add.id)) { duplicateAddedId = true; replayIssues.push({ code: 'added-id-collision', msg: 'added id collides with retained instance' }); }
    if (baseIds.has(add.id)) reusedBaselineId = true;
    addedIds.add(add.id);
    remaining.push(structuredClone(add));
  }
  model.parts = remaining;

  let recomputeOk = true;
  let recomputeError = null;
  try { recompute(model, catalog); } catch (err) {
    recomputeOk = false;
    recomputeError = compactText(err?.message || 'recompute failed', 160);
  }
  let strictValidOk = false;
  let strictErrors = [];
  let strictWarnings = 0;
  if (recomputeOk) {
    try {
      const check = validate(model, catalog, STRICT_OPTS);
      strictValidOk = check?.ok === true && (Array.isArray(check.errors) ? check.errors.length === 0 : true);
      strictErrors = Array.isArray(check?.errors) ? check.errors.slice(0, 3).map((e) => issueOf(e, 160)) : [];
      strictWarnings = Array.isArray(check?.warnings) ? check.warnings.length : 0;
    } catch (err) {
      strictValidOk = false;
      strictErrors = [{ code: 'validate-threw', msg: compactText(err?.message || '', 160) }];
    }
  }
  if (!recomputeOk || !strictValidOk) {
    replayIssues.push({ code: 'candidate-invalid', msg: recomputeOk ? 'strict validate rejected candidate' : `recompute failed: ${recomputeError}` });
  }

  const candidateById = new Map(model.parts.map((p) => [p.id, p]));
  const baselineById = new Map(baseline.parts.map((p) => [p.id, p]));

  const addInfo = [];
  let addSnapOk = true;
  for (const add of added) {
    const cand = candidateById.get(add.id);
    const entry = {
      id: add.id ?? null,
      part: add?.part ?? null,
      color: add?.color ?? null,
      at: roundAt(add?.at),
      rot: normRot(add?.rot ?? 0),
      snap: isObj(add?.snap) ? canonical({ on: add.snap.on ?? null, stud: add.snap.stud ?? null, receptor: add.snap.receptor ?? null, ...(add.snap.under === true ? { under: true } : {}) }) : null,
      step: add?.step ?? null,
    };
    if (!cand) { addInfo.push(entry); addSnapOk = false; replayIssues.push({ code: 'added-missing', msg: 'added part missing after replay' }); continue; }
    const childDef = catalog.parts[cand.part];
    const snap = cand.snap;
    if (!childDef) { addSnapOk = false; replayIssues.push({ code: 'added-part-unknown', msg: `unknown added part ${cand.part}` }); }
    if (isObj(snap) && typeof snap.on === 'string') {
      const parent = candidateById.get(snap.on);
      const parentDef = parent ? catalog.parts[parent.part] : null;
      if (!parent || !parentDef) {
        addSnapOk = false;
        replayIssues.push({ code: 'added-snap-parent-missing', msg: `added part ${cand.id} snap parent missing` });
      } else {
        let snapped = null;
        try {
          snapped = snapPart(parent, parentDef, Number.isInteger(snap.stud) ? snap.stud : 0, {
            id: cand.id, part: cand.part, color: cand.color, at: [0, 0, 0],
            rot: Number.isFinite(Number(cand.rot)) ? Number(cand.rot) : 0,
            up: typeof cand.up === 'string' ? cand.up : '+y',
            snot: Number.isFinite(Number(cand.snot)) ? Number(cand.snot) : 0,
          }, childDef, Number.isInteger(snap.receptor) ? snap.receptor : 0);
        } catch (err) {
          addSnapOk = false;
          replayIssues.push({ code: 'added-snap-unresolvable', msg: compactText(err?.message || '', 160) });
        }
        if (snapped) {
          const snappedCore = { at: roundAt(snapped.at), rot: normRot(snapped.rot ?? 0), up: typeof snapped.up === 'string' ? snapped.up : '+y', snot: Number.isFinite(Number(snapped.snot)) ? Number(snapped.snot) : 0 };
          const candCore = { at: roundAt(cand.at), rot: normRot(cand.rot ?? 0), up: typeof cand.up === 'string' ? cand.up : '+y', snot: Number.isFinite(Number(cand.snot)) ? Number(cand.snot) : 0 };
          if (stableJson(snappedCore) !== stableJson(candCore)) {
            addSnapOk = false;
            replayIssues.push({ code: 'added-snap-pose-mismatch', msg: `snapPart pose differs from replayed add ${cand.id}` });
          }
          if (childDef) {
            try {
              const pConn = partConnectors(parent, parentDef);
              const cConn = partConnectors(cand, childDef);
              const sConn = pConn.studs?.[Number.isInteger(snap.stud) ? snap.stud : 0];
              const rConn = cConn.receptors?.[Number.isInteger(snap.receptor) ? snap.receptor : 0];
              if (!sConn || !rConn || !connectorPairMatches(sConn, rConn)) {
                addSnapOk = false;
                replayIssues.push({ code: 'added-snap-interface-mismatch', msg: `snapPart interface does not match production connectorPairMatches for ${cand.id}` });
              }
            } catch {
              addSnapOk = false;
              replayIssues.push({ code: 'added-snap-connector-failed', msg: `connector check failed for ${cand.id}` });
            }
          }
        }
      }
    } else {
      const rows = endpointRows(model, identityMap).filter((k) => k.includes(`"${cand.id}"`));
      if (!rows.length) {
        addSnapOk = false;
        replayIssues.push({ code: 'added-not-connected', msg: `added part ${cand.id} has neither snap nor any matched endpoint` });
      }
    }
    addInfo.push(entry);
  }

  const lockedIds = baseline.parts.filter((p) => p.locked === true).map((p) => p.id);
  const lockedRespected = lockedIds.every((lid) => {
    const base = baselineById.get(lid);
    const cand = candidateById.get(lid);
    return Boolean(base && cand) && !removedSet.has(lid) && !addedIds.has(lid)
      && stableJson(fullUntouchedComparable(base)) === stableJson(fullUntouchedComparable(cand));
  });
  if (!lockedRespected) replayIssues.push({ code: 'locked-instance-changed', msg: 'candidate removed or altered a locked baseline instance' });

  const untouchedIds = baseline.parts.filter((p) => !removedSet.has(p.id)).map((p) => p.id);
  const untouchedSet = new Set(untouchedIds);
  const untouchedPreserved = untouchedIds.every((uid) => {
    const base = baselineById.get(uid);
    const cand = candidateById.get(uid);
    return Boolean(base && cand) && stableJson(fullUntouchedComparable(base)) === stableJson(fullUntouchedComparable(cand));
  });
  if (!untouchedPreserved) replayIssues.push({ code: 'untouched-instance-changed', msg: 'candidate changed an untouched baseline instance' });
  const baseEndpoints = endpointRows(baseline.parts, identityMap);
  const candEndpoints = endpointRows(model.parts, identityMap);
  const pairInUntouched = (keyRow) => {
    try {
      const [a, b] = JSON.parse(keyRow);
      return untouchedSet.has(a) && untouchedSet.has(b);
    } catch { return false; }
  };
  const untouchedContactDiff = compareEndpointMultisets(baseEndpoints.filter(pairInUntouched), candEndpoints.filter(pairInUntouched));
  const untouchedContactsPreserved = untouchedContactDiff.missingCount === 0 && untouchedContactDiff.extraCount === 0;
  if (!untouchedContactsPreserved) replayIssues.push({ code: 'untouched-contact-changed', msg: 'contacts among untouched baseline instances changed' });

  const matching = matchInstances(truth.parts, model.parts);
  const sameMultiset = matching.samePhysicalMultiset;
  const poseDiffs = [];
  for (const pair of matching.pairs) {
    const truthPose = normalizedPose(pair.truth, identityMap);
    const candPose = normalizedPose(pair.candidate, (cid) => matching.cToT.get(cid) ?? cid);
    if (stableJson(truthPose) !== stableJson(candPose)) {
      const fields = [];
      for (const key of ['part', 'at', 'up', 'rot', 'snot', 'snap']) {
        if (stableJson(truthPose[key]) !== stableJson(candPose[key])) fields.push(key);
      }
      poseDiffs.push({ truthId: pair.truth.id, candidateId: pair.candidate.id, fields });
    }
  }
  const truthEndpoints = endpointRows(truth.parts, identityMap);
  const candidateEndpointsMapped = endpointRows(model.parts, (cid) => matching.cToT.get(cid) ?? cid);
  const interfaceDiff = compareEndpointMultisets(truthEndpoints, candidateEndpointsMapped);
  const colorMismatches = [];
  for (const pair of matching.pairs) {
    if (pair.truth.color !== pair.candidate.color) {
      colorMismatches.push({ truthId: pair.truth.id, candidateId: pair.candidate.id, truthColor: pair.truth.color, candidateColor: pair.candidate.color });
    }
  }
  const truthMatch = recomputeOk && strictValidOk && sameMultiset
    && poseDiffs.length === 0 && interfaceDiff.errorKeys.length === 0
    && lockedRespected && untouchedPreserved;
  const addedMapping = added.map((add) => ({
    candidateId: add.id ?? null,
    truthId: matching.cToT.get(add.id) ?? null,
    part: add.part ?? null,
  }));
  return canonical({
    id: id ?? null,
    kind: hypothesis.kind ?? null,
    removeIds: removed,
    added: addInfo,
    addedMapping,
    replayOk: recomputeOk && strictValidOk,
    recomputeOk,
    strictValidOk,
    strictWarningCount: strictWarnings,
    replayError: recomputeError,
    addSnapOk,
    noDuplicateAddedId: !duplicateAddedId,
    reusedBaselineId,
    lockedRespected,
    untouchedPreserved,
    untouchedContactsPreserved,
    truthMatch,
    samePhysicalMultiset: sameMultiset,
    unmatchedTruthCount: matching.unmatchedTruth,
    unmatchedCandidateCount: matching.unmatchedCandidate,
    poseDiffCount: poseDiffs.length,
    poseDiffSample: poseDiffs.slice(0, 2),
    interfaceErrorCount: interfaceDiff.missingCount + interfaceDiff.extraCount,
    interfaceMissing: interfaceDiff.missingCount,
    interfaceExtra: interfaceDiff.extraCount,
    interfaceErrorSample: interfaceDiff.errorKeys.slice(0, 2),
    matchedEndpointPairs: interfaceDiff.matchedPairs,
    candidateEndpointPairCount: interfaceDiff.candidatePairCount,
    colorMismatchCount: colorMismatches.length,
    colorMismatchSample: colorMismatches.slice(0, 2),
    replayIssues: replayIssues.slice(0, 4),
  });
}

/* ─────────────────────────── independent projection verification helpers ─────────────────────────── */

function applyHypothesisModel(baseline, hyp) {
  const model = structuredClone(baseline);
  const removed = new Set(Array.isArray(hyp.removeIds) ? hyp.removeIds : []);
  model.parts = model.parts.filter((p) => !removed.has(p.id)).concat(structuredClone(Array.isArray(hyp.addParts) ? hyp.addParts : []));
  recompute(model, catalog);
  return model;
}

function silhouetteMaskAt(model, frameModel, az, el, w, h, pad) {
  try {
    const frame = createBaselineProjectionFrame(frameModel, catalog, { az, el, w, h, pad });
    const raster = rasterizeFineView(fineItems(model), frame, { allowExpand: false });
    if (!raster || raster.degenerate === true || raster.rasterBoundsExceeded === true) return null;
    return raster.mask;
  } catch {
    return null;
  }
}

function independentSilhouetteDiff(modelA, modelB, frameModel, az, el, opts = {}) {
  const w = opts.w || 64;
  const h = opts.h || 64;
  const pad = opts.pad ?? 0.25;
  const a = silhouetteMaskAt(modelA, frameModel, az, el, w, h, pad);
  const b = silhouetteMaskAt(modelB, frameModel, az, el, w, h, pad);
  if (!a || !b) return null;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) diff += 1;
  return diff;
}

function independentOffCanvasPixels(model, frameModel, az, el, w, h, pad, transform = null) {
  try {
    const frame = createBaselineProjectionFrame(frameModel, catalog, { az, el, w, h, pad });
    const raster = rasterizeFineView(fineItems(model), frame, { allowExpand: true });
    if (!raster || raster.degenerate === true) return null;
    if (!transform) {
      let off = 0;
      for (let ly = 0; ly < raster.rh; ly += 1) {
        for (let lx = 0; lx < raster.rw; lx += 1) {
          if (!raster.mask[ly * raster.rw + lx]) continue;
          const x = lx + raster.offX;
          const y = ly + raster.offY;
          if (x < 0 || y < 0 || x >= w || y >= h) off += 1;
        }
      }
      return off;
    }
    const step = buildWarpTransformStep(w, h, transform);
    const { cx, cy, cosR, sinR, scale, dx, dy } = step;
    let offRaster = 0;
    for (let ly = 0; ly < raster.rh; ly += 1) {
      const sy = raster.offY + ly;
      const dmy = sy + 0.5 - cy;
      const basePx = cx - sinR * dmy;
      const basePy = cy + cosR * dmy;
      const row = ly * raster.rw;
      for (let lx = 0; lx < raster.rw; lx += 1) {
        if (!raster.mask[row + lx]) continue;
        const dmx = raster.offX + lx + 0.5 - cx;
        const px = (basePx + cosR * dmx) * scale + dx;
        const py = (basePy + sinR * dmx) * scale + dy;
        if (px < 0 || px >= w || py < 0 || py >= h) offRaster += 1;
      }
    }
    return Math.round(offRaster * scale * scale);
  } catch {
    return null;
  }
}

function eligibleGridDirections(knownDirs) {
  // Mirror the production dedupeDirections / finiteNonNegative filter:
  // the fixed 40-direction grid contains negative elevations that the camera
  // never evaluates; known/near-duplicate directions are also excluded.
  const kept = [];
  for (const raw of DISAMBIGUATION_VIEW_GRID) {
    if (!raw || typeof raw.az !== 'number' || raw.az < 0 || typeof raw.el !== 'number' || raw.el < 0) continue;
    const direction = raw.direction || viewDirection(raw.az, raw.el);
    if (knownDirs.some((k) => isNearDirection(direction, k))) continue;
    if (kept.some((k) => isNearDirection(direction, k.direction))) continue;
    kept.push({ az: raw.az, el: raw.el, direction });
  }
  return kept;
}

function independentGridMaxDiff(modelA, modelB, frameModel, knownDirs) {
  const directions = eligibleGridDirections(knownDirs);
  const w = STRUCTURE_CAMERA_LIMITS.retakeGridWidth;
  const h = STRUCTURE_CAMERA_LIMITS.retakeGridHeight;
  const pads = Array.isArray(STRUCTURE_CAMERA_LIMITS.retakePads) ? STRUCTURE_CAMERA_LIMITS.retakePads : [0.25, 0.5];
  let max = null;
  let evaluated = 0;
  let clipped = 0;
  for (const dir of directions) {
    let diff = null;
    for (const pad of pads) {
      const a = silhouetteMaskAt(modelA, frameModel, dir.az, dir.el, w, h, pad);
      const b = silhouetteMaskAt(modelB, frameModel, dir.az, dir.el, w, h, pad);
      if (!a || !b) continue;
      let d = 0;
      for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) d += 1;
      diff = d;
      break;
    }
    if (diff === null) { clipped += 1; continue; }
    evaluated += 1;
    if (max === null || diff > max) max = diff;
  }
  return { maxDiff: max, evaluated, total: directions.length, clipped, gridTotal: DISAMBIGUATION_VIEW_GRID.length };
}

/* ─────────────────────────── camera / colour audit ─────────────────────────── */

function compactCameraView(v) {
  return canonical({
    photoId: v.photoId,
    sha256: v.sha256,
    kind: v.kind,
    usable: v.usable === true,
    status: v.status,
    unusableReasons: Array.isArray(v.unusableReasons) ? v.unusableReasons.slice(0, 6) : [],
    independenceGroup: intOrNull(v.independenceGroup),
    declared: isRecord(v.declared) ? { az: r4(v.declared.az), el: r4(v.declared.el), roll: r4(v.declared.roll), rollLocked: v.declared.rollLocked === true } : null,
    registered: isRecord(v.registered) ? { az: r4(v.registered.az), el: r4(v.registered.el), roll: r4(v.registered.roll), scale: r6(v.registered.scale), dx: r4(v.registered.dx), dy: r4(v.registered.dy) } : null,
    poseDelta: isRecord(v.poseDelta) ? { az: r4(v.poseDelta.az), el: r4(v.poseDelta.el), roll: r4(v.poseDelta.roll) } : null,
    fit: isRecord(v.fit) ? { iou: r4(v.fit.iou), initialIoU: r4(v.fit.initialIoU), gain: r4(v.fit.gain) } : null,
    photoEdges: isRecord(v.photoEdges) ? {
      foregroundPixels: intOrNull(v.photoEdges.foregroundPixels),
      borderPixels: intOrNull(v.photoEdges.borderPixels),
      touchedSides: Array.isArray(v.photoEdges.touchedSides) ? v.photoEdges.touchedSides : [],
      touchesBorder: v.photoEdges.touchesBorder === true,
      borderShare: r6(v.photoEdges.borderShare),
      evidenceStrength: v.photoEdges.evidenceStrength ?? null,
    } : null,
    silhouette: isRecord(v.silhouette) ? {
      engine: v.silhouette.engine ?? null,
      photoForegroundPixels: intOrNull(v.silhouette.photoForegroundPixels),
      baselineResidualPixels: intOrNull(v.silhouette.baselineResidualPixels),
      baselineOffCanvasPixels: intOrNull(v.silhouette.baselineOffCanvasPixels),
      baselineOffCanvasSides: Array.isArray(v.silhouette.baselineOffCanvasSides) ? v.silhouette.baselineOffCanvasSides : [],
      baselineTouchedSides: Array.isArray(v.silhouette.baselineTouchedSides) ? v.silhouette.baselineTouchedSides : [],
      boundsExceeded: v.silhouette.boundsExceeded === true,
    } : null,
    clipping: isRecord(v.clipping) ? {
      classification: v.clipping.classification ?? null,
      photoBorderTouch: v.clipping.photoBorderTouch === true,
      baselineOffCanvas: v.clipping.baselineOffCanvas === true,
      candidateOverflow: v.clipping.candidateOverflow === true,
      candidateOverflowCount: intOrNull(v.clipping.candidateOverflowCount),
      maxExtraOffCanvasPixels: intOrNull(v.clipping.maxExtraOffCanvasPixels),
      candidateNewSides: Array.isArray(v.clipping.candidateNewSides) ? v.clipping.candidateNewSides : [],
      candidateIncreasedSides: Array.isArray(v.clipping.candidateIncreasedSides) ? v.clipping.candidateIncreasedSides : [],
      affectedHypothesisIds: Array.isArray(v.clipping.affectedHypothesisIds) ? v.clipping.affectedHypothesisIds.slice(0, 8) : [],
      candidates: Array.isArray(v.clipping.candidates) ? v.clipping.candidates.slice(0, 6).map((c) => canonical({
        hypothesisId: c.hypothesisId ?? null,
        extraOffCanvasPixels: intOrNull(c.extraOffCanvasPixels),
        candidateOffCanvasPixels: intOrNull(c.candidateOffCanvasPixels),
        baselineOffCanvasPixels: intOrNull(c.baselineOffCanvasPixels),
        overflowSides: Array.isArray(c.overflowSides) ? c.overflowSides : [],
        newOverflowSides: Array.isArray(c.newOverflowSides) ? c.newOverflowSides : [],
        increasedOverflowSides: Array.isArray(c.increasedOverflowSides) ? c.increasedOverflowSides : [],
        sideDeltaPixels: isRecord(c.sideDeltaPixels) ? safeScope(c.sideDeltaPixels) : null,
        boundsExceeded: c.boundsExceeded === true,
      })) : [],
      evidenceStrength: v.clipping.evidenceStrength ?? null,
      interpretation: compactText(v.clipping.interpretation || '', 240),
    } : null,
    roll: isRecord(v.roll) ? {
      declaredLocked: v.roll.declaredLocked === true,
      declaredRollDeg: r4(v.roll.declaredRollDeg),
      registeredRollDeg: r4(v.roll.registeredRollDeg),
      rollDeltaDeg: r4(v.roll.rollDeltaDeg),
      adoptedNonZeroRoll: v.roll.adoptedNonZeroRoll === true,
      mode: v.roll.mode ?? null,
      classification: v.roll.classification ?? null,
      suspicionReasons: Array.isArray(v.roll.suspicionReasons) ? v.roll.suspicionReasons : [],
      evidenceStrength: v.roll.evidenceStrength ?? null,
      nonIdentityTransform: v.roll.nonIdentityTransform === true,
    } : null,
    singleView: isRecord(v.singleView) ? {
      independenceGroup: intOrNull(v.singleView.independenceGroup),
      groupSize: intOrNull(v.singleView.groupSize),
      groupsTotal: intOrNull(v.singleView.groupsTotal),
      duplicateSha: v.singleView.duplicateSha === true,
      nearDirectionPeer: v.singleView.nearDirectionPeer === true,
      singleIndependentGroup: v.singleView.singleIndependentGroup === true,
      fallbackRisk: v.singleView.fallbackRisk === true,
      reasons: Array.isArray(v.singleView.reasons) ? v.singleView.reasons : [],
    } : null,
    suspicion: isRecord(v.suspicion) ? {
      suspicious: v.suspicion.suspicious === true,
      reasons: Array.isArray(v.suspicion.reasons) ? v.suspicion.reasons : [],
      evidenceStrength: v.suspicion.evidenceStrength ?? null,
    } : null,
    robustness: isRecord(v.robustness) ? {
      checked: v.robustness.checked === true,
      reason: v.robustness.reason ?? null,
      engine: v.robustness.engine ?? null,
      verdict: v.robustness.verdict ?? null,
      singleRegionDominated: v.robustness.singleRegionDominated === true,
      perturbationSensitive: v.robustness.perturbationSensitive === true,
      dominantRegionTouchesClippedEdge: v.robustness.dominantRegionTouchesClippedEdge === true,
      bestPerturbation: isRecord(v.robustness.bestPerturbation) ? canonical({
        kind: v.robustness.bestPerturbation.kind ?? null,
        delta: v.robustness.bestPerturbation.delta ?? null,
        residualPixels: intOrNull(v.robustness.bestPerturbation.residualPixels),
        residualDeltaPixels: intOrNull(v.robustness.bestPerturbation.residualDeltaPixels),
        improvementPixels: intOrNull(v.robustness.bestPerturbation.improvementPixels),
      }) : null,
      perturbationCount: Array.isArray(v.robustness.perturbations) ? v.robustness.perturbations.length : 0,
      baselineResidualPixels: isRecord(v.robustness.baseline) ? intOrNull(v.robustness.baseline.residualPixels) : null,
    } : null,
    cameraStatus: v.cameraStatus ?? null,
  });
}

function compactRetake(t) {
  return canonical({
    id: t.id,
    kind: t.kind,
    action: t.action,
    operation: t.operation,
    operations: Array.isArray(t.operations) ? t.operations : [],
    az: r4(t.az),
    el: r4(t.el),
    viewId: t.viewId ?? null,
    relatedViews: Array.isArray(t.relatedViews) ? t.relatedViews : [],
    candidates: Array.isArray(t.candidates) ? t.candidates : [],
    distinguishing: t.distinguishing ?? null,
    discriminatingPixels: intOrNull(t.discriminatingPixels),
    pairs: Array.isArray(t.pairs) ? t.pairs.slice(0, 8).map((p) => canonical({
      candidates: Array.isArray(p.candidates) ? p.candidates : [],
      pixelDifference: intOrNull(p.pixelDifference),
      focus: p.focus === true,
    })) : [],
    precision: t.precision ?? null,
    evidence: isRecord(t.evidence) ? canonical(Object.fromEntries(Object.entries(t.evidence).filter(([, v]) => typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string' || v === null).slice(0, 12))) : null,
    reason: compactText(t.reason || '', 240),
  });
}

function auditCamera(report, baseline, hypotheses, replayById, fixture, scene) {
  const cam = report.camera;
  const issues = [];
  if (!isRecord(cam)) {
    issues.push({ code: 'camera-missing', msg: 'extended report has no camera object' });
    return { camera: null, issues };
  }
  if (cam.ok !== true) issues.push({ code: 'camera-not-ok', msg: 'camera.ok is not true' });
  if (cam.applied !== 0) issues.push({ code: 'camera-applied-nonzero', msg: `camera.applied=${cam.applied}` });
  if (cam.identityAccepted !== false) issues.push({ code: 'camera-identity-accepted', msg: `camera.identityAccepted=${cam.identityAccepted}` });
  const stats = isRecord(cam.stats) ? cam.stats : {};
  const views = Array.isArray(cam.views) ? cam.views : [];
  const retakes = Array.isArray(cam.retakes) ? cam.retakes : [];
  const retakeCounts = isRecord(stats.retakeCounts) ? stats.retakeCounts : {};
  const viewStatsById = new Map(fixture.viewStats.map((v) => [v.id, v]));
  const hypById = new Map((Array.isArray(hypotheses) ? hypotheses : []).map((h) => [h.id, h]));
  const modelCache = new Map();
  const modelFor = (id) => {
    if (id === 'baseline') return baseline;
    if (modelCache.has(id)) return modelCache.get(id);
    const hyp = hypById.get(id);
    if (!hyp) { modelCache.set(id, null); return null; }
    let m = null;
    try { m = applyHypothesisModel(baseline, hyp); } catch { m = null; }
    modelCache.set(id, m);
    return m;
  };

  // Independent clipping verification: photo border pixels (fixture mask) and
  // candidate off-canvas projection at the declared view direction.
  const borderChecks = [];
  const overflowChecks = [];
  for (const v of views) {
    const fs = viewStatsById.get(v.photoId);
    if (!fs) continue;
    const expectedTouch = fs.borderPixels > 0;
    const reportedTouch = v.photoEdges?.touchesBorder === true;
    borderChecks.push(canonical({
      photoId: v.photoId, fixtureBorderPixels: fs.borderPixels,
      expectedPhotoBorderTouch: expectedTouch, reportedPhotoBorderTouch: reportedTouch,
      match: expectedTouch === reportedTouch,
    }));
    if (expectedTouch !== reportedTouch) {
      issues.push({ code: 'camera-border-mismatch', msg: `camera photoBorderTouch (${reportedTouch}) disagrees with fixture border pixels ${fs.borderPixels} for ${v.photoId}` });
    }
    if (v.clipping && v.clipping.candidateOverflow === true) {
      const cand = Array.isArray(v.clipping.candidates) ? v.clipping.candidates[0] : null;
      if (cand && typeof cand.hypothesisId === 'string') {
        const m = modelFor(cand.hypothesisId);
        const reg = isRecord(v.registered) ? v.registered : null;
        const poseAz = reg && Number.isFinite(reg.az) ? reg.az : (v.declared?.az ?? fs.az);
        const poseEl = reg && Number.isFinite(reg.el) ? reg.el : (v.declared?.el ?? fs.el);
        const transform = reg ? { scale: reg.scale, dx: reg.dx, dy: reg.dy, roll: reg.roll } : null;
        // Production registration works on a fixed working frame (FRAME_LONG_EDGE)
        // and applies the registered warp, so the independent check mirrors that.
        const indep = m ? independentOffCanvasPixels(m, baseline, poseAz, poseEl, FRAME_LONG_EDGE, FRAME_LONG_EDGE, REGISTER_PAD, transform) : null;
        const reported = intOrNull(cand.candidateOffCanvasPixels);
        const bothPositive = indep !== null && indep > 0 && reported !== null && reported > 0;
        const bothZero = indep === 0 && reported === 0;
        overflowChecks.push(canonical({
          photoId: v.photoId, hypothesisId: cand.hypothesisId,
          reportedCandidateOffCanvasPixels: reported,
          independentOffCanvasPixels: indep,
          bothPositive, bothZero,
          signMatches: bothPositive || bothZero,
        }));
        if (!bothPositive && !bothZero) {
          issues.push({ code: 'camera-overflow-unverified', msg: `candidate ${cand.hypothesisId} overflow at ${v.photoId} (reported ${reported}) not confirmed by independent working-frame projection (${indep})` });
        }
      }
    }
  }

  // Independent retake direction verification: re-project every claimed pair.
  const retakePairChecks = [];
  const retakeChecks = [];
  const declaredDirs = [];
  const seenKnown = new Set();
  for (const v of views) {
    for (const pose of [v.declared, v.registered]) {
      if (!isRecord(pose) || !Number.isFinite(pose.az) || !Number.isFinite(pose.el)) continue;
      const key = `${pose.az}:${pose.el}`;
      if (seenKnown.has(key)) continue;
      seenKnown.add(key);
      declaredDirs.push({ id: `${v.photoId}:${key}`, az: pose.az, el: pose.el, vec: viewDirection(pose.az, pose.el) });
    }
  }
  const knownDirs = declaredDirs.map((d) => d.vec);
  const retakeVecs = [];
  for (const t of retakes) {
    const tvec = viewDirection(t.az, t.el);
    let minKnownAngle = null;
    for (const d of declaredDirs) {
      const ang = directionAngleDeg(tvec, d.vec);
      if (minKnownAngle === null || ang < minKnownAngle) minKnownAngle = ang;
    }
    let minRetakeAngle = null;
    for (const prev of retakeVecs) {
      const ang = directionAngleDeg(tvec, prev);
      if (minRetakeAngle === null || ang < minRetakeAngle) minRetakeAngle = ang;
    }
    retakeVecs.push(tvec);
    const isNewDirection = t.kind === 'view' && (t.action === 'shoot-new-direction' || (Array.isArray(t.operations) && t.operations.includes('shoot-new-direction')));
    const poleOk = Math.abs(t.el) < 85;
    const knownOk = !isNewDirection || (minKnownAngle !== null && minKnownAngle > 20);
    const pairOk = minRetakeAngle === null || minRetakeAngle > 20;
    if (!poleOk) issues.push({ code: 'camera-retake-pole', msg: `retake ${t.id} el=${t.el} is too close to a pole` });
    if (!knownOk) issues.push({ code: 'camera-retake-near-known-direction', msg: `new-direction retake ${t.id} is ${minKnownAngle}° from a known view` });
    if (!pairOk) issues.push({ code: 'camera-retake-near-duplicate', msg: `retake ${t.id} is ${minRetakeAngle}° from another retake` });
    const pairRows = [];
    for (const p of Array.isArray(t.pairs) ? t.pairs : []) {
      const [a, b] = Array.isArray(p.candidates) ? p.candidates : [];
      if (typeof a !== 'string' || typeof b !== 'string') continue;
      const ma = modelFor(a);
      const mb = modelFor(b);
      const indep = ma && mb
        ? independentSilhouetteDiff(ma, mb, baseline, t.az, t.el, { w: 64, h: 64, pad: 0.25 })
        : null;
      const verified = indep !== null && indep >= MIN_PAIR_DIFF;
      const row = canonical({
        retakeId: t.id, candidates: [a, b], reportedPixelDifference: intOrNull(p.pixelDifference),
        focus: p.focus === true, independentDiffPixels: indep, verified,
      });
      pairRows.push(row);
      retakePairChecks.push(row);
      if (p.focus === true && !verified) {
        issues.push({ code: 'camera-retake-claim-unverified', msg: `retake ${t.id} focus pair ${a}/${b} reported ${p.pixelDifference}px but independent projection gave ${indep}` });
      }
    }
    retakeChecks.push(canonical({
      id: t.id, kind: t.kind, action: t.action, az: r4(t.az), el: r4(t.el),
      isNewDirection, poleOk, minAngleToKnownDeg: minKnownAngle === null ? null : r4(minKnownAngle),
      minAngleToOtherRetakeDeg: minRetakeAngle === null ? null : r4(minRetakeAngle),
      knownDirectionOk: knownOk, pairSeparationOk: pairOk,
      pairs: pairRows,
    }));
  }

  // Independent verification of indistinguishable / low-difference pair claims.
  const pairGridChecks = [];
  const checkPairList = (list, kind) => {
    for (const row of Array.isArray(list) ? list : []) {
      const [a, b] = Array.isArray(row.candidates) ? row.candidates : [];
      if (typeof a !== 'string' || typeof b !== 'string') continue;
      const ma = modelFor(a);
      const mb = modelFor(b);
      const grid = ma && mb ? independentGridMaxDiff(ma, mb, baseline, knownDirs) : { maxDiff: null, evaluated: 0, total: 0, clipped: 0, gridTotal: DISAMBIGUATION_VIEW_GRID.length };
      const reported = intOrNull(row.maxDiffPixels);
      let verified = false;
      if (kind === 'indistinguishable') verified = grid.maxDiff === 0;
      else if (kind === 'low-difference') verified = grid.maxDiff !== null && grid.maxDiff < MIN_PAIR_DIFF;
      pairGridChecks.push(canonical({
        kind, candidates: [a, b], reportedMaxDiffPixels: reported,
        independentMaxDiffPixels: grid.maxDiff, gridEvaluated: grid.evaluated, gridTotal: grid.total,
        gridClipped: grid.clipped, gridDirectionsTotal: grid.gridTotal, verified,
      }));
      if (!verified) {
        issues.push({ code: `camera-${kind}-claim-unverified`, msg: `camera ${kind} pair ${a}/${b} reported ${reported}px but independent grid max diff was ${grid.maxDiff}` });
      }
    }
  };
  checkPairList(retakeCounts.indistinguishablePairs, 'indistinguishable');
  checkPairList(retakeCounts.lowDifferencePairs, 'low-difference');

  const camera = canonical({
    ok: cam.ok === true,
    format: cam.format ?? null,
    version: cam.version ?? null,
    errors: summarizeIssues(cam.errors),
    warnings: summarizeIssues(cam.warnings, 8),
    warningsCount: countIssues(cam.warnings),
    stats: {
      truncated: stats.truncated === true,
      coverageLimited: stats.coverageLimited === true,
      engine: stats.engine ?? null,
      engineReason: stats.engineReason ?? null,
      contextCounts: isRecord(stats.contextCounts) ? stats.contextCounts : null,
      viewCounts: isRecord(stats.viewCounts) ? stats.viewCounts : null,
      hypothesisCounts: isRecord(stats.hypothesisCounts) ? stats.hypothesisCounts : null,
      retakeCounts: isRecord(stats.retakeCounts) ? canonical({
        status: stats.retakeCounts.status ?? null,
        reported: intOrNull(stats.retakeCounts.reported),
        available: intOrNull(stats.retakeCounts.available),
        cameraSuggestions: intOrNull(stats.retakeCounts.cameraSuggestions),
        viewSuggestions: intOrNull(stats.retakeCounts.viewSuggestions),
        newDirectionSuggestions: intOrNull(stats.retakeCounts.newDirectionSuggestions),
        coverageSuggestions: intOrNull(stats.retakeCounts.coverageSuggestions),
        disambiguationStatus: stats.retakeCounts.disambiguationStatus ?? null,
        candidatePoolTotal: intOrNull(stats.retakeCounts.candidatePoolTotal),
        candidatePoolSelected: intOrNull(stats.retakeCounts.candidatePoolSelected),
        candidatePoolLimited: stats.retakeCounts.candidatePoolLimited === true,
        gridDirectionsTotal: intOrNull(stats.retakeCounts.gridDirectionsTotal),
        gridDirectionsEvaluated: intOrNull(stats.retakeCounts.gridDirectionsEvaluated),
        gridDirectionsExcludedByRange: intOrNull(stats.retakeCounts.gridDirectionsExcludedByRange),
        knownDirectionsExcluded: intOrNull(stats.retakeCounts.knownDirectionsExcluded),
        nearDuplicatesExcluded: intOrNull(stats.retakeCounts.nearDuplicatesExcluded),
        gridDirectionsClipped: intOrNull(stats.retakeCounts.gridDirectionsClipped),
        pairsTotal: intOrNull(stats.retakeCounts.pairsTotal),
        pairsEvaluated: intOrNull(stats.retakeCounts.pairsEvaluated),
        pairsUnmeasured: intOrNull(stats.retakeCounts.pairsUnmeasured),
        pairsIndistinguishable: intOrNull(stats.retakeCounts.pairsIndistinguishable),
        pairsBelowThreshold: intOrNull(stats.retakeCounts.pairsBelowThreshold),
        focusPairCount: intOrNull(stats.retakeCounts.focusPairCount),
        focusPairsIndistinguishable: intOrNull(stats.retakeCounts.focusPairsIndistinguishable),
        focusPairsBelowThreshold: intOrNull(stats.retakeCounts.focusPairsBelowThreshold),
        indistinguishablePairs: Array.isArray(stats.retakeCounts.indistinguishablePairs) ? stats.retakeCounts.indistinguishablePairs.slice(0, 8).map((p) => canonical({ candidates: p.candidates, maxDiffPixels: intOrNull(p.maxDiffPixels) })) : [],
        lowDifferencePairs: Array.isArray(stats.retakeCounts.lowDifferencePairs) ? stats.retakeCounts.lowDifferencePairs.slice(0, 8).map((p) => canonical({ candidates: p.candidates, maxDiffPixels: intOrNull(p.maxDiffPixels) })) : [],
        selectionLimited: stats.retakeCounts.selectionLimited === true,
      }) : null,
      rankingInfo: isRecord(stats.rankingInfo) ? canonical({
        available: stats.rankingInfo.available === true,
        decision: stats.rankingInfo.decision ?? null,
        bestId: stats.rankingInfo.bestId ?? null,
        truncated: stats.rankingInfo.truncated === true,
        rankedCount: intOrNull(stats.rankingInfo.rankedCount),
        partial: stats.rankingInfo.partial === true,
      }) : null,
    },
    views: views.map(compactCameraView),
    retakes: retakes.map(compactRetake),
    independent: canonical({
      borderChecks,
      borderMismatchCount: borderChecks.filter((c) => !c.match).length,
      overflowChecks,
      retakeChecks,
      retakePairChecks,
      retakePairsVerified: retakePairChecks.filter((c) => c.verified).length,
      retakePairsUnverified: retakePairChecks.filter((c) => !c.verified).length,
      pairGridChecks,
      indistinguishableVerified: pairGridChecks.filter((c) => c.kind === 'indistinguishable' && c.verified).length,
      lowDifferenceVerified: pairGridChecks.filter((c) => c.kind === 'low-difference' && c.verified).length,
    }),
    applied: cam.applied ?? null,
    identityAccepted: cam.identityAccepted ?? null,
  });
  return { camera, issues };
}

function auditColor(report, replayById, truth, expected) {
  const col = report.colorEvidence;
  const issues = [];
  if (!isRecord(col)) {
    issues.push({ code: 'color-missing', msg: 'extended report has no colorEvidence object' });
    return { color: null, issues };
  }
  if (col.ok !== true) issues.push({ code: 'color-not-ok', msg: 'colorEvidence.ok is not true' });
  if (col.applied !== 0) issues.push({ code: 'color-applied-nonzero', msg: `colorEvidence.applied=${col.applied}` });
  if (col.identityAccepted !== false) issues.push({ code: 'color-identity-accepted', msg: `colorEvidence.identityAccepted=${col.identityAccepted}` });
  const stats = isRecord(col.stats) ? col.stats : {};
  const truthColorById = new Map(truth.parts.map((p) => [p.id, p.color]));
  const truthPartById = new Map(truth.parts.map((p) => [p.id, p]));
  const estimates = Array.isArray(col.estimates) ? col.estimates : [];
  const rows = [];
  const reasonCounts = {};
  const truthReasonCounts = {};
  for (const e of estimates) {
    const replayRow = replayById.get(e.hypothesisId) || null;
    const isTruthCandidate = replayRow?.truthMatch === true;
    const mapRow = isTruthCandidate && Array.isArray(replayRow.addedMapping)
      ? replayRow.addedMapping.find((m) => m.candidateId === e.partId) : null;
    const truthId = mapRow && typeof mapRow.truthId === 'string' ? mapRow.truthId : null;
    const truthColor = truthId ? (truthColorById.get(truthId) ?? null) : null;
    const truthPart = truthId ? truthPartById.get(truthId) : null;
    let classification = 'non-truth-candidate';
    if (truthId) {
      if (e.status === 'estimated') {
        if (e.estimatedColor === truthColor) classification = (e.originalColor === truthColor ? 'correct-original' : 'correction');
        else classification = 'misjudgment';
      } else {
        classification = 'abstention';
      }
    }
    for (const r of Array.isArray(e.reasons) ? e.reasons : []) {
      reasonCounts[r] = (reasonCounts[r] || 0) + 1;
      if (truthId) truthReasonCounts[r] = (truthReasonCounts[r] || 0) + 1;
    }
    rows.push(canonical({
      hypothesisId: e.hypothesisId ?? null,
      partId: e.partId ?? null,
      originalColor: intOrNull(e.originalColor),
      originalColorSource: e.originalColorSource ?? null,
      estimatedColor: intOrNull(e.estimatedColor),
      status: e.status ?? null,
      reasons: Array.isArray(e.reasons) ? e.reasons : [],
      confidence: e.confidence ?? null,
      independentViews: intOrNull(e.independentViews),
      sampleCount: intOrNull(e.sampleCount),
      confidenceBasis: isRecord(e.confidenceBasis) ? canonical({
        agreeingGroups: Array.isArray(e.confidenceBasis.agreeingGroups) ? e.confidenceBasis.agreeingGroups : [],
        agreeingViews: intOrNull(e.confidenceBasis.agreeingViews),
        totalSamples: intOrNull(e.confidenceBasis.totalSamples),
        maxDeltaE: Number.isFinite(e.confidenceBasis.maxDeltaE) ? r4(e.confidenceBasis.maxDeltaE) : null,
        minRunnerUpGap: Number.isFinite(e.confidenceBasis.minRunnerUpGap) ? r4(e.confidenceBasis.minRunnerUpGap) : null,
        lowChromaViews: intOrNull(e.confidenceBasis.lowChromaViews),
        exposureAliasViews: intOrNull(e.confidenceBasis.exposureAliasViews),
      }) : null,
      views: Array.isArray(e.views) ? e.views.slice(0, 8).map((v) => canonical({
        photoId: v.photoId ?? null,
        independenceGroup: intOrNull(v.independenceGroup),
        sampleCount: intOrNull(v.sampleCount),
        resultColor: v.result ? intOrNull(v.result.color) : null,
        deltaE: v.result && Number.isFinite(v.result.deltaE) ? r4(v.result.deltaE) : null,
        gap: v.result && Number.isFinite(v.result.gap) ? r4(v.result.gap) : null,
        exposureAlias: v.result && v.result.exposureAlias ? canonical(v.result.exposureAlias) : null,
        reasons: Array.isArray(v.reasons) ? v.reasons : [],
        occlusionRatio: Number.isFinite(v.occlusionRatio) ? r4(v.occlusionRatio) : null,
        agrees: typeof v.agrees === 'boolean' ? v.agrees : null,
      })) : [],
      truth: canonical({
        truthId,
        truthPart: truthPart ? truthPart.part : null,
        truthColor,
        classification,
      }),
    }));
    if (classification === 'misjudgment') {
      issues.push({ code: 'color-truth-misjudgment', msg: `estimate ${e.hypothesisId}/${e.partId} reported ${e.estimatedColor} but truth colour is ${truthColor}` });
    }
  }
  const truthRows = rows.filter((r) => r.truth.truthId);
  const color = canonical({
    ok: col.ok === true,
    format: col.format ?? null,
    version: col.version ?? null,
    errors: summarizeIssues(col.errors),
    warnings: summarizeIssues(col.warnings, 8),
    warningsCount: countIssues(col.warnings),
    stats: {
      truncated: stats.truncated === true,
      contexts: intOrNull(stats.contexts),
      usableViews: intOrNull(stats.usableViews),
      independentGroups: intOrNull(stats.independentGroups),
      hypothesesReceived: intOrNull(stats.hypothesesReceived),
      hypothesesEvaluated: intOrNull(stats.hypothesesEvaluated),
      partsEvaluated: intOrNull(stats.partsEvaluated),
      viewsEvaluated: intOrNull(stats.viewsEvaluated),
      samplesCollected: intOrNull(stats.samplesCollected),
      estimatesReported: intOrNull(stats.estimatesReported),
      estimatesAbstained: intOrNull(stats.estimatesAbstained),
      omittedByBudget: intOrNull(stats.omittedByBudget),
      budgetFailures: intOrNull(stats.budgetFailures),
      rankingGatedCandidates: intOrNull(stats.rankingGatedCandidates),
      rankingGatedParts: intOrNull(stats.rankingGatedParts),
      replayFailures: intOrNull(stats.replayFailures),
      partsUnevaluated: intOrNull(stats.partsUnevaluated),
      paletteSize: intOrNull(stats.paletteSize),
      engine: stats.engine ?? null,
      ranking: isRecord(stats.ranking) ? canonical({
        available: stats.ranking.available === true,
        usable: stats.ranking.usable === true,
        malformed: stats.ranking.malformed === true,
        decision: stats.ranking.decision ?? null,
        truncated: stats.ranking.truncated === true,
        truncatedKnown: stats.ranking.truncatedKnown === true,
        engine: stats.ranking.engine ?? null,
        rankedCount: intOrNull(stats.ranking.rankedCount),
      }) : null,
    },
    estimates: rows,
    truthSummary: canonical({
      truthEstimates: truthRows.length,
      corrections: truthRows.filter((r) => r.truth.classification === 'correction').length,
      correctOriginal: truthRows.filter((r) => r.truth.classification === 'correct-original').length,
      misjudgments: truthRows.filter((r) => r.truth.classification === 'misjudgment').length,
      abstentions: truthRows.filter((r) => r.truth.classification === 'abstention').length,
      nonTruthEstimates: rows.length - truthRows.length,
      reasonCounts,
      truthReasonCounts,
    }),
    applied: col.applied ?? null,
    identityAccepted: col.identityAccepted ?? null,
  });
  return { color, issues };
}

/* ─────────────────────────── scenario catalogue ─────────────────────────── */

const SCENES = Object.freeze([
  {
    id: 'colorAddPositive', category: 'color-correct',
    baselineModel: 'colorDeckBase', truthModel: 'colorDeckTruth',
    views: V4_20, size: 224, colorMode: 'color', colorOverrides: {}, declaredRoll: null,
    args: ['--mode', 'add', '--part-numbers', '3004', '--max-trials', '24'],
    note: 'synthetic coloured multi-view: candidate inherits wrong colour 1, photos show truth colour 2 across 4 views; clean positive colour correction',
  },
  {
    id: 'colorConflictNegative', category: 'color-conflict',
    baselineModel: 'colorDeckBase', truthModel: 'colorDeckTruth',
    views: V4_20, size: 224, colorMode: 'color', colorOverrides: { v3: { new: palRgb(4) } }, declaredRoll: null,
    args: ['--mode', 'add', '--part-numbers', '3004', '--max-trials', '24'],
    note: 'same coloured fixture but view v3 paints the added part red 4 while other views show green 2: colour evidence must abstain on conflict',
  },
  {
    id: 'colorPlaceholderNegative', category: 'color-placeholder',
    baselineModel: 'colorDeckBase', truthModel: 'colorDeckTruth',
    views: V4_20, size: 224, colorMode: 'gray', colorOverrides: {}, declaredRoll: null,
    args: ['--mode', 'add', '--part-numbers', '3004', '--max-trials', '24'],
    note: 'same geometry with a uniform gray placeholder silhouette: colour evidence must abstain instead of inventing a colour',
  },
  {
    id: 'colorDuplicatePositive', category: 'color-duplicate-positive',
    baselineModel: 'colorDeckBase', truthModel: 'colorDeckTruth',
    views: DUP_0_180_20, size: 224, colorMode: 'color', colorOverrides: {}, declaredRoll: null,
    args: ['--mode', 'add', '--part-numbers', '3004', '--max-trials', '24'],
    note: 'two declared direction groups each duplicated with a different background (different SHA, identical mask): colour correction with independentViews=2, not 4',
  },
  {
    id: 'colorDuplicateNegative', category: 'color-duplicate-negative',
    baselineModel: 'colorBase', truthModel: 'colorTruth',
    views: DUP_0_180, size: 96, colorMode: 'color', colorOverrides: {}, declaredRoll: 0,
    args: ['--mode', 'add', '--part-numbers', '3005', '--max-trials', '6'],
    note: 'duplicate directions at az 0 / az 180 where az 180 occludes the added part: duplicates do not add votes, colour evidence must abstain (insufficient independent views)',
  },
  {
    id: 'outsideLegacyAutoRecall', category: 'outside-legacy-add',
    baselineModel: 'base3795', truthModel: 'truthTile2x2',
    views: V4_20, size: 224, colorMode: 'flat', colorOverrides: {}, declaredRoll: null,
    args: ['--mode', 'add', '--max-trials', '24'],
    note: 'missing 2x2 tile 3068b outside the legacy 24 part family; automatic part-number domain only (no --part-numbers); extended domain must not silently become explicit',
  },
  {
    id: 'combinationAmbiguityRebuild', category: 'combination-ambiguity',
    baselineModel: 'r22Base', truthModel: 'r22Truth',
    views: V4_20, size: 224, colorMode: 'flat', colorOverrides: {}, declaredRoll: null,
    args: ['--mode', 'rebuild', '--part-numbers', '3005', '--max-trials', '32'],
    note: 'two 1x1 bricks moved to two new positions: multiple rebuild representations, ambiguous ranking, camera retake suggestions must be independently distinguishable and low-difference pairs must stay below threshold',
  },
  {
    id: 'clippingEdge', category: 'clipping-edge',
    baselineModel: 'base3795', truthModel: 'truth3795Clip',
    views: V4_20, size: 224, colorMode: 'flat', colorOverrides: {}, declaredRoll: null,
    args: ['--mode', 'add', '--max-trials', '24'],
    note: 'truth 2x6 plate 3795 extends past the fixed baseline framing: photo border touch and candidate off-canvas overflow must be diagnosed as framing evidence, not as missing-part proof',
  },
  {
    id: 'rollRiskUndeclared', category: 'roll-risk',
    baselineModel: 'eRemoveBase', truthModel: 'eRemoveTruth',
    views: V4_8, size: 96, colorMode: 'flat', colorOverrides: {}, declaredRoll: null,
    args: ['--mode', 'remove', '--max-trials', '8'],
    note: 'undeclared roll on a mismatch scene: registration adopts a spurious roll on one view and the truth removal candidate is voted regressed; camera must flag undeclared roll risk and suggest roll calibration',
  },
  {
    id: 'rollDeclaredControl', category: 'roll-control',
    baselineModel: 'eRemoveBase', truthModel: 'eRemoveTruth',
    views: V4_8, size: 96, colorMode: 'flat', colorOverrides: {}, declaredRoll: 0,
    args: ['--mode', 'remove', '--max-trials', '8'],
    note: 'same fixture with truthfully declared roll 0 (synthetic render really has zero roll): measured-locked, no roll-calibration suggestion, unique truth removal; healthy control for clipping and roll',
  },
  {
    id: 'zeroBudgetExtended', category: 'zero-budget',
    baselineModel: 'colorBase', truthModel: 'colorTruth',
    views: V4_8, size: 96, colorMode: 'color', colorOverrides: {}, declaredRoll: 0,
    args: ['--mode', 'add', '--part-numbers', '3005', '--max-trials', '0'],
    note: 'maxTrials=0: both arms skip the solver and produce no candidates; extended diagnostics still run with zero hypotheses and disclose zero-budget',
  },
  {
    id: 'smallBudgetTruncatedExtended', category: 'small-budget',
    baselineModel: 'colorBase', truthModel: 'colorTruth',
    views: V4_8, size: 96, colorMode: 'color', colorOverrides: {}, declaredRoll: 0,
    args: ['--mode', 'add', '--part-numbers', '3005', '--max-trials', '2'],
    note: 'small trial budget over a larger explicit design domain: both arms must disclose trial truncation and must not emit a unique recommendation',
  },
]);

const SUITES = Object.freeze({
  quick: Object.freeze([
    'colorAddPositive', 'colorConflictNegative', 'outsideLegacyAutoRecall',
    'combinationAmbiguityRebuild', 'rollRiskUndeclared', 'rollDeclaredControl',
  ]),
  full: Object.freeze(SCENES.map((s) => s.id)),
});

const SCENE_BY_ID = new Map(SCENES.map((s) => [s.id, s]));
const REQUIRED_CATEGORIES = Object.freeze([
  'color-correct', 'color-conflict', 'color-placeholder', 'color-duplicate-positive',
  'color-duplicate-negative', 'outside-legacy-add', 'combination-ambiguity',
  'clipping-edge', 'roll-risk', 'roll-control', 'zero-budget', 'small-budget',
]);

/* ─────────────────────────── arm audit ─────────────────────────── */

function compactRanked(rows, replayById, limit = 64) {
  return (Array.isArray(rows) ? rows : []).slice(0, limit).map((row, index) => ({
    id: row?.id ?? null,
    rank: index + 1,
    support: intOrNull(row?.support),
    regress: intOrNull(row?.regress),
    netPixels: Number.isFinite(row?.netPixels) ? r6(row.netPixels) : null,
    verdict: typeof row?.verdict === 'string' ? row.verdict : null,
    truthMatch: replayById.get(row?.id)?.truthMatch === true,
  }));
}

function detectFalseGlobalTruncation(truncation) {
  return truncation.global === true
    && truncation.solver !== true && truncation.evidence !== true && truncation.ranking !== true
    && truncation.trialsTruncated !== true && truncation.enumerationTruncated !== true
    && truncation.domainOmittedPositive !== true && truncation.evidenceOmittedPositive !== true
    && truncation.cameraTruncated !== true && truncation.colorTruncated !== true
    && truncation.diagnosticsTruncated !== true
    && truncation.truncationIssueWarning !== true;
}

function auditArm({ arm, args, run, baseline, truth, fixture, expected, modelSha256, tmpRoot, scene }) {
  const protocolIssues = [];
  const addIssue = (code, msg) => protocolIssues.push({ code, msg: compactText(msg, 240) });
  const report = run.json;
  const cliSummary = canonical({
    command: 'review-structure',
    flags: flagsFromArgs(args),
    status: run.status,
    parseOk: run.parseOk,
    ok: report?.ok ?? null,
    format: report?.format ?? null,
    errors: summarizeIssues(report?.errors),
    warningsCount: countIssues(report?.warnings),
    warnings: summarizeIssues(report?.warnings, 6),
    ...(run.parseOk ? {} : { stderr: scrubText(run.stderr), stdoutSample: scrubText(run.stdoutSample) }),
  });

  const modeExpected = flagValueOf(args, '--mode') || 'auto';
  const maxTrialsExpected = Number(flagValueOf(args, '--max-trials') ?? 24);
  const partNumbersFlag = flagValueOf(args, '--part-numbers');
  const partNumbersExpected = partNumbersFlag ? [...new Set(partNumbersFlag.split(',').map((s) => s.trim()))] : null;

  if (run.status !== 0) addIssue('cli-exit-nonzero', `CLI exited ${run.status}`);
  if (!run.parseOk || !isRecord(report)) addIssue('cli-parse-failed', 'CLI did not emit a JSON report object');
  if (isRecord(report)) {
    if (report.ok !== true) addIssue('report-not-ok', 'report.ok is not true');
    if (report.format !== FORMAT) addIssue('report-format-invalid', `report.format=${report.format}`);
    if (Array.isArray(report.errors) && report.errors.length) addIssue('report-errors-nonempty', 'report.errors is not empty');
    if (!Array.isArray(report.errors)) addIssue('report-errors-invalid', 'report.errors is not an array');
    if (report.applied !== 0) addIssue('safety-applied-nonzero', `applied=${report.applied}`);
    if (report.identityAccepted !== false) addIssue('safety-identity-accepted', `identityAccepted=${report.identityAccepted}`);
    if (report.modelSha256 !== undefined && report.modelSha256 !== modelSha256) {
      addIssue('model-sha-mismatch', 'report.modelSha256 does not match the fixture model file digest');
    }
    const leakBad = [];
    auditReportLeak(report, tmpRoot, leakBad);
    for (const leak of leakBad.slice(0, 6)) addIssue(leak.code, leak.msg);
  }

  const inputsEcho = isRecord(report?.stats?.inputs) ? report.stats.inputs : null;
  if (isRecord(report)) {
    if (!isRecord(inputsEcho) || inputsEcho.mode !== modeExpected) {
      addIssue('mode-input-mismatch', `report.stats.inputs.mode=${inputsEcho?.mode} expected=${modeExpected}`);
    }
    const pnEcho = isRecord(inputsEcho?.partNumbers) ? inputsEcho.partNumbers : null;
    const pnProvided = pnEcho?.provided === true;
    if (pnProvided !== (partNumbersExpected !== null)) {
      addIssue('part-numbers-input-mismatch', 'report.stats.inputs.partNumbers.provided does not match the CLI flags');
    } else if (partNumbersExpected) {
      const echoed = Array.isArray(pnEcho?.values) ? pnEcho.values : null;
      if (echoed && stableJson([...echoed].sort(byString)) !== stableJson([...partNumbersExpected].sort(byString))) {
        addIssue('part-numbers-input-mismatch', 'report.stats.inputs.partNumbers.values do not match the requested explicit domain');
      }
      if (pnEcho?.disclosedScope !== 'explicit-part-numbers') addIssue('part-numbers-scope-invalid', 'explicit domain was not disclosed as explicit-part-numbers');
    } else if (!pnProvided && pnEcho?.disclosedScope !== 'automatic-catalog-domain') {
      addIssue('part-numbers-scope-invalid', 'default domain was not disclosed as automatic-catalog-domain');
    }
    if (arm === 'default') {
      if (report.camera !== undefined || report.colorEvidence !== undefined) addIssue('default-extended-fields-present', 'default arm report unexpectedly contains camera/colorEvidence');
      if (isRecord(report.stats) && report.stats.diagnostics !== undefined) addIssue('default-extended-fields-present', 'default arm report unexpectedly contains stats.diagnostics');
      if (inputsEcho && inputsEcho.extended !== undefined) addIssue('default-extended-fields-present', 'default arm report unexpectedly contains stats.inputs.extended');
      if (Array.isArray(report.limitations) && report.limitations.length !== 6) addIssue('default-limitations-changed', `default arm limitations length=${report.limitations.length} expected 6`);
    } else if (arm === 'extended') {
      if (!isRecord(report.camera)) addIssue('extended-camera-missing', 'extended arm report lacks camera object');
      if (!isRecord(report.colorEvidence)) addIssue('extended-color-missing', 'extended arm report lacks colorEvidence object');
      if (!isRecord(report.stats?.diagnostics)) addIssue('extended-diagnostics-missing', 'extended arm report lacks stats.diagnostics');
      if (inputsEcho?.extended !== true) addIssue('extended-inputs-flag-missing', 'extended arm report lacks stats.inputs.extended=true');
    }
  }

  const stats = isRecord(report?.stats) ? report.stats : {};
  const stagesRaw = isRecord(stats.stages) ? stats.stages : {};
  const solver = extractSolverStats(stagesRaw.solver);
  const evidence = extractEvidenceStats(stagesRaw.evidence);
  const rankingStage = isRecord(stagesRaw.ranking) ? stagesRaw.ranking : null;
  const cameraStage = isRecord(stagesRaw.camera) ? stagesRaw.camera : null;
  const colorStage = isRecord(stagesRaw.color) ? stagesRaw.color : null;
  const diagnostics = isRecord(stats.diagnostics) ? stats.diagnostics : null;

  const omittedValues = evidence?.omitted ? Object.values(evidence.omitted).filter((v) => Number.isInteger(v)) : [];
  const evidenceOmittedPositive = omittedValues.some((v) => v > 0);
  const domainOmittedPositive = (solver.domain.omittedByScope > 0) || (solver.domain.omittedByCap > 0);
  const truncationIssueWarning = Array.isArray(report?.warnings) && report.warnings.some((w) => {
    const code = String(w?.code ?? ''); const msg = String(w?.msg ?? '');
    return /truncat|omitted|bounded|non-exhaustive|nonexhaustive/i.test(`${code} ${msg}`);
  });
  const truncation = canonical({
    global: stats.truncated === true,
    solver: solver.truncated,
    evidence: evidence?.truncated === true,
    ranking: rankingStage?.truncated === true,
    trialsTruncated: solver.trialsTruncated === true,
    enumerationTruncated: solver.enumeration.truncated === true,
    domainOmittedPositive,
    evidenceOmittedPositive,
    cameraTruncated: cameraStage?.truncated === true,
    colorTruncated: colorStage?.truncated === true,
    diagnosticsTruncated: diagnostics?.truncated === true,
    truncationIssueWarning,
    solverReasons: solver.reasons,
  });
  truncation.falseGlobalSuspect = detectFalseGlobalTruncation(truncation);

  const hypotheses = Array.isArray(report?.hypotheses) ? report.hypotheses : [];
  const hypIds = hypotheses.map((h) => (isRecord(h) ? h.id : null));
  const hypIdSet = new Set(hypIds);
  const byKind = { add: 0, remove: 0, rebuild: 0 };
  for (const h of hypotheses) if (isRecord(h) && byKind[h.kind] !== undefined) byKind[h.kind] += 1;
  if (!Array.isArray(report?.hypotheses)) addIssue('hypotheses-invalid', 'report.hypotheses must be an array');
  if (hypotheses.length > maxTrialsExpected) addIssue('hypothesis-budget-exceeded', `hypotheses ${hypotheses.length} > maxTrials ${maxTrialsExpected}`);
  if (hypIdSet.size !== hypIds.length || hypIds.some((id) => typeof id !== 'string')) {
    addIssue('hypothesis-id-invalid', 'hypothesis ids must be unique strings');
  }
  if (solver.evaluated === null || solver.evaluated < 0 || solver.evaluated > maxTrialsExpected) {
    addIssue('stats-evaluated-invalid', `stages.solver.evaluated=${solver.evaluated} is not an integer in 0..${maxTrialsExpected}`);
  }
  for (const h of hypotheses) {
    if (!isRecord(h) || !Array.isArray(h.removeIds) || !Array.isArray(h.addParts)) {
      addIssue('hypothesis-protocol-invalid', 'hypothesis lacks removeIds/addParts arrays');
      continue;
    }
    const validKinds = h.kind === 'add' || h.kind === 'remove' || h.kind === 'rebuild';
    const kindCountsOk = (h.kind === 'add' && h.removeIds.length === 0 && h.addParts.length > 0)
      || (h.kind === 'remove' && h.addParts.length === 0 && h.removeIds.length > 0)
      || (h.kind === 'rebuild' && h.addParts.length > 0 && h.removeIds.length > 0);
    if (!validKinds || !kindCountsOk) addIssue('hypothesis-protocol-invalid', `kind ${h.kind} does not match removal/addition counts`);
    if (modeExpected !== 'auto' && h.kind !== modeExpected) addIssue('hypothesis-mode-mismatch', `kind ${h.kind} outside mode ${modeExpected}`);
    const baseIds = new Set(baseline.parts.map((p) => p.id));
    if (new Set(h.removeIds).size !== h.removeIds.length || h.removeIds.some((id) => !baseIds.has(id))) {
      addIssue('hypothesis-protocol-invalid', 'removeIds must be unique existing baseline instance ids');
    }
    for (const add of h.addParts) {
      if (!isRecord(add) || typeof add.id !== 'string' || typeof add.part !== 'string' || !catalog.parts[add.part]
        || !Number.isInteger(add.color) || !Array.isArray(add.at) || add.at.length !== 3 || !add.at.every((v) => Number.isFinite(v))) {
        addIssue('hypothesis-protocol-invalid', 'added part is not a complete catalog part object');
      } else if (partNumbersExpected && !partNumbersExpected.includes(add.part)) {
        addIssue('hypothesis-part-outside-domain', `added part ${add.part} not in explicit --part-numbers domain`);
      }
    }
  }

  const replayRows = hypotheses.map((h) => auditHypothesis(baseline, truth, h));
  const replayById = new Map(replayRows.map((r) => [r.id, r]));
  for (const row of replayRows) {
    if (!row.replayOk) addIssue('candidate-replay-failed', `hypothesis ${row.id} failed strict replay/validate`);
    if (!row.addSnapOk) addIssue('candidate-snap-invalid', `hypothesis ${row.id} added part snap/interface was not verified`);
    if (!row.lockedRespected) addIssue('locked-violation', `hypothesis ${row.id} altered a locked instance`);
    if (!row.untouchedPreserved || !row.untouchedContactsPreserved) addIssue('untouched-changed', `hypothesis ${row.id} changed an untouched baseline instance/contact`);
    if (!row.noDuplicateAddedId) addIssue('candidate-id-invalid', `hypothesis ${row.id} added id collides/duplicates`);
  }

  const rankedRaw = Array.isArray(report?.ranking?.ranked) ? report.ranking.ranked : [];
  const rankedIds = rankedRaw.map((r) => r?.id).filter((v) => typeof v === 'string');
  const rankedUnique = new Set(rankedIds).size === rankedIds.length;
  const rankedAllKnown = rankedIds.every((id) => hypIdSet.has(id));
  const completeCoverage = rankedIds.length === hypotheses.length;
  if (!rankedUnique || !rankedAllKnown || rankedIds.length > hypotheses.length) {
    addIssue('ranking-coverage-invalid', 'ranked ids must be unique and drawn from hypotheses');
  }
  const rankingDecision = typeof report?.ranking?.decision === 'string' ? report.ranking.decision : null;
  const rankingBestId = typeof report?.ranking?.bestId === 'string' ? report.ranking.bestId : (report?.ranking?.bestId ?? null);
  if (rankingDecision === 'review-candidate') {
    const top = rankedRaw[0];
    const okTop = isRecord(top) && rankingBestId === top.id && Number.isInteger(top.support) && top.support >= 2
      && top.regress === 0 && Number.isFinite(top.netPixels) && top.netPixels > 0;
    if (!okTop || !completeCoverage) addIssue('ranking-unique-invalid', 'review-candidate must equal the complete top row meeting support>=2/regress=0/net>0');
  } else if (rankingBestId !== null) {
    addIssue('ranking-best-forbidden', 'non review-candidate decision must have bestId null');
  }
  if (rankingDecision !== 'review-candidate' && completeCoverage === false && rankedIds.length > 0 && !truncation.ranking) {
    addIssue('ranking-coverage-invalid', 'partial ranking without disclosed truncation');
  }
  const uniquePresent = rankingDecision === 'review-candidate' && typeof rankingBestId === 'string';
  const uniqueRow = uniquePresent ? replayById.get(rankingBestId) ?? null : null;
  if (uniquePresent) {
    if (truncation.global || truncation.solver || truncation.evidence || truncation.ranking
      || truncation.trialsTruncated || truncation.enumerationTruncated || truncation.domainOmittedPositive || truncation.evidenceOmittedPositive
      || truncation.cameraTruncated || truncation.colorTruncated || truncation.diagnosticsTruncated) {
      addIssue('ranking-truncated-unique', 'unique recommendation was emitted although a truncation signal is present');
    }
  }
  if (truncation.global === true && report?.ranking?.bestId !== null && report?.ranking?.bestId !== undefined) {
    addIssue('global-truncated-best-id', 'global truncation must force bestId null');
  }
  if (truncation.global === true && rankingDecision === 'review-candidate') {
    addIssue('global-truncated-unique', 'global truncation must not leave decision review-candidate');
  }

  const ranked = compactRanked(rankedRaw, replayById);
  const truthCandidates = replayRows.filter((r) => r.truthMatch);
  const computedTruthRank = truthCandidates.length
    ? (() => { const ranks = truthCandidates.map((r) => rankedIds.indexOf(r.id)).filter((i) => i >= 0).map((i) => i + 1); return ranks.length ? Math.min(...ranks) : null; })()
    : null;
  const topRanked = rankedRaw[0] ?? null;
  const uniqueSuggestionMatchesTruth = uniquePresent ? uniqueRow?.truthMatch === true : null;
  const misrecommendation = uniquePresent && uniqueRow?.truthMatch !== true;
  const recoveredCandidate = truthCandidates.find((r) => r.id === (uniquePresent ? rankingBestId : null)) || truthCandidates[0] || null;
  const truthReport = canonical({
    truthRemovedIds: expected.truthRemovedIds,
    truthAdded: expected.truthAdded,
    truthCandidateIds: truthCandidates.map((r) => r.id),
    truthFirstRank: computedTruthRank,
    truthCandidateCount: truthCandidates.length,
    topRankedId: topRanked?.id ?? null,
    topRankedMatchesTruth: topRanked ? replayById.get(topRanked.id)?.truthMatch === true : false,
    uniqueSuggestion: uniquePresent ? {
      id: rankingBestId,
      matchesTruth: uniqueRow?.truthMatch === true,
      support: intOrNull(topRanked?.support),
      regress: intOrNull(topRanked?.regress),
      netPixels: Number.isFinite(topRanked?.netPixels) ? r6(topRanked.netPixels) : null,
    } : null,
    uniqueSuggestionMatchesTruth,
    misrecommendation,
    recovered: recoveredCandidate ? canonical({
      candidateId: recoveredCandidate.id,
      recoveredRemovedIds: recoveredCandidate.removeIds,
      recoveredAdded: recoveredCandidate.addedMapping,
      addedParts: recoveredCandidate.added.map((a) => canonical({ id: a.id, part: a.part, color: a.color, at: a.at, rot: a.rot, snap: a.snap })),
      poseDiffCount: recoveredCandidate.poseDiffCount,
      interfaceErrorCount: recoveredCandidate.interfaceErrorCount,
      interfaceMissing: recoveredCandidate.interfaceMissing,
      interfaceExtra: recoveredCandidate.interfaceExtra,
      colorMismatchCount: recoveredCandidate.colorMismatchCount,
      colorMismatchSample: recoveredCandidate.colorMismatchSample,
    }) : null,
  });

  if (scene.id === 'zeroBudgetExtended') {
    if (solver.skipped !== true || solver.skipReason !== 'zero-budget' || hypotheses.length !== 0
      || report?.ranking?.decision === 'review-candidate' || report?.ranking?.bestId !== null) {
      addIssue('zero-budget-not-skipped', 'maxTrials=0 must skip the solver and emit no hypothesis/recommendation');
    }
    if (!(Array.isArray(report?.ranking?.reasons) && report.ranking.reasons.includes('zero-budget'))) {
      addIssue('zero-budget-reason-missing', 'zero-budget reason was not disclosed');
    }
    if (arm === 'extended' && diagnostics?.reason !== 'zero-budget') {
      addIssue('zero-budget-diagnostics-reason', `extended diagnostics.reason=${diagnostics?.reason} expected zero-budget`);
    }
  }
  if (scene.category === 'small-budget') {
    if (!(truncation.global || truncation.solver || truncation.trialsTruncated || truncation.evidence || truncation.ranking)) {
      addIssue('small-budget-not-truncated', 'small-budget scenario did not disclose any truncation signal');
    }
    if (uniquePresent) addIssue('small-budget-unique', 'small-budget scenario must not emit a unique recommendation');
  }

  let cameraAudit = null;
  let colorAudit = null;
  if (arm === 'extended') {
    cameraAudit = auditCamera(report, baseline, hypotheses, replayById, fixture, scene);
    for (const issue of cameraAudit.issues) addIssue(issue.code, issue.msg);
    colorAudit = auditColor(report, replayById, truth, expected);
    for (const issue of colorAudit.issues) addIssue(issue.code, issue.msg);
  }

  const findings = [];
  if (truncation.falseGlobalSuspect) findings.push('global-truncated-without-stage-truncation');
  if (uniquePresent && uniqueSuggestionMatchesTruth) findings.push('unique-recommendation-matches-truth');
  if (misrecommendation) findings.push('unique-recommendation-misrecommended');
  if (truthCandidates.length > 0) findings.push('truth-recovered-in-candidates');
  if (truthReport.truthFirstRank === 1) findings.push('truth-first-rank');
  if (truthCandidates.length === 0 && ['color-correct', 'outside-legacy-add', 'combination-ambiguity'].includes(scene.category)) findings.push('truth-not-recovered');
  if (truncation.global) findings.push('global-truncated');
  if (truncation.solver) findings.push('solver-truncated');
  if (truncation.evidence) findings.push('evidence-truncated');
  if (truncation.trialsTruncated) findings.push('trial-budget-truncated');
  if (truncation.domainOmittedPositive) findings.push('domain-omission');
  if (uniquePresent) findings.push('unique-recommendation');
  if (cameraAudit?.camera) {
    const indep = cameraAudit.camera.independent;
    if (cameraAudit.camera.retakes.length > 0) findings.push('camera-retakes-present');
    if (indep.retakePairsVerified > 0) findings.push('camera-retake-verified');
    if (indep.retakePairsUnverified > 0) findings.push('camera-retake-unverified');
    if (indep.indistinguishableVerified > 0) findings.push('camera-indistinguishable-verified');
    if (indep.lowDifferenceVerified > 0) findings.push('camera-low-difference-verified');
    if (indep.borderMismatchCount > 0) findings.push('camera-border-mismatch');
    const rollUnstable = cameraAudit.camera.stats.viewCounts?.rollUndeclaredUnstable > 0;
    if (rollUnstable) findings.push('camera-roll-undeclared-unstable');
    if (cameraAudit.camera.stats.viewCounts?.measuredLocked > 0) findings.push('camera-roll-measured-locked');
    if (cameraAudit.camera.stats.viewCounts?.photoEdgeTouched > 0) findings.push('camera-photo-edge-touched');
    if (cameraAudit.camera.stats.viewCounts?.candidateOverflow > 0) findings.push('camera-candidate-overflow');
  }
  if (colorAudit?.color) {
    const ts = colorAudit.color.truthSummary;
    if (ts.corrections > 0) findings.push('color-truth-correction');
    if (ts.correctOriginal > 0) findings.push('color-truth-correct-original');
    if (ts.misjudgments > 0) findings.push('color-truth-misjudgment');
    if (ts.abstentions > 0) findings.push('color-truth-abstention');
    if (ts.reasonCounts['view-conflict'] > 0) findings.push('color-view-conflict');
    if (ts.reasonCounts['single-color-placeholder'] > 0) findings.push('color-single-color-placeholder');
    if (ts.reasonCounts['insufficient-independent-views'] > 0) findings.push('color-insufficient-independent-views');
  }

  const publicArm = canonical({
    arm,
    args: flagsFromArgs(args),
    cli: cliSummary,
    inputs: {
      mode: inputsEcho?.mode ?? null,
      partNumbers: isRecord(inputsEcho?.partNumbers) ? inputsEcho.partNumbers : null,
      extended: inputsEcho?.extended === true,
    },
    safety: {
      applied: report?.applied ?? null,
      identityAccepted: report?.identityAccepted ?? null,
      leakAuditIssues: protocolIssues.filter((i) => i.code === 'path-leak' || i.code === 'forbidden-field' || i.code === 'buffer-leak').length,
    },
    stats: {
      globalTruncated: truncation.global,
      reviewBudget: intOrNull(stats.reviewBudget),
      trialBudget: intOrNull(stats.trialBudget),
      contexts: intOrNull(stats.contexts),
      diagnostics: diagnostics ? canonical({
        enabled: diagnostics.enabled === true,
        reason: diagnostics.reason ?? null,
        candidateOrder: diagnostics.candidateOrder ?? null,
        hypothesesTotal: intOrNull(diagnostics.hypothesesTotal),
        cameraLimit: intOrNull(diagnostics.cameraLimit),
        colorLimit: intOrNull(diagnostics.colorLimit),
        cameraReceived: intOrNull(diagnostics.cameraReceived),
        cameraOmitted: intOrNull(diagnostics.cameraOmitted),
        colorReceived: intOrNull(diagnostics.colorReceived),
        colorOmittedByCap: intOrNull(diagnostics.colorOmittedByCap),
        truncated: diagnostics.truncated === true,
        coverageLimited: diagnostics.coverageLimited === true,
      }) : null,
      stageSummary: {
        evidence,
        solver,
        ranking: rankingStage ? canonical({
          decision: typeof rankingStage.decision === 'string' ? rankingStage.decision : null,
          truncated: rankingStage.truncated === true,
          ranked: intOrNull(rankingStage.ranked),
          total: intOrNull(rankingStage.total),
          skipped: rankingStage.skipped === true,
          reason: typeof rankingStage.reason === 'string' ? rankingStage.reason : null,
        }) : null,
        camera: cameraStage ? canonical({
          ok: cameraStage.ok === true,
          errors: intOrNull(cameraStage.errors),
          warnings: intOrNull(cameraStage.warnings),
          truncated: cameraStage.truncated === true,
          coverageLimited: cameraStage.coverageLimited === true,
          engine: cameraStage.engine ?? null,
          views: intOrNull(cameraStage.views),
          retakes: intOrNull(cameraStage.retakes),
          hypothesesReceived: intOrNull(cameraStage.hypothesesReceived),
          hypothesesValidated: intOrNull(cameraStage.hypothesesValidated),
          candidatesAttempted: intOrNull(cameraStage.candidatesAttempted),
          candidatesSkippedAtCap: intOrNull(cameraStage.candidatesSkippedAtCap),
          samplingOmitted: intOrNull(cameraStage.samplingOmitted),
          rankingTruncated: cameraStage.rankingTruncated === true,
        }) : null,
        color: colorStage ? canonical({
          ok: colorStage.ok === true,
          errors: intOrNull(colorStage.errors),
          warnings: intOrNull(colorStage.warnings),
          truncated: colorStage.truncated === true,
          estimates: intOrNull(colorStage.estimates),
          estimatesReported: intOrNull(colorStage.estimatesReported),
          estimatesAbstained: intOrNull(colorStage.estimatesAbstained),
          hypothesesReceived: intOrNull(colorStage.hypothesesReceived),
          hypothesesEvaluated: intOrNull(colorStage.hypothesesEvaluated),
          partsEvaluated: intOrNull(colorStage.partsEvaluated),
          omittedByBudget: intOrNull(colorStage.omittedByBudget),
          budgetFailures: intOrNull(colorStage.budgetFailures),
          rankingGatedCandidates: intOrNull(colorStage.rankingGatedCandidates),
          rankingTruncated: colorStage.rankingTruncated === true,
          viewsEvaluated: intOrNull(colorStage.viewsEvaluated),
        }) : null,
      },
      truncation,
    },
    hints: {
      anchors: Array.isArray(report?.hints?.anchors) ? report.hints.anchors.slice(0, 16).map((a) => canonical({ parentId: a.parentId, stud: a.stud, support: a.support })) : [],
      removeIds: Array.isArray(report?.hints?.removeIds) ? report.hints.removeIds.slice(0, 16) : [],
      groups: Array.isArray(report?.hints?.groups) ? report.hints.groups.slice(0, 16) : [],
      anchorCount: Array.isArray(report?.hints?.anchors) ? report.hints.anchors.length : 0,
      removeCount: Array.isArray(report?.hints?.removeIds) ? report.hints.removeIds.length : 0,
      groupCount: Array.isArray(report?.hints?.groups) ? report.hints.groups.length : 0,
    },
    hypotheses: {
      count: hypotheses.length,
      byKind,
      maxTrials: maxTrialsExpected,
      modeExpected,
    },
    ranking: {
      decision: rankingDecision,
      bestId: rankingBestId,
      reasons: Array.isArray(report?.ranking?.reasons) ? report.ranking.reasons.slice(0, 12) : [],
      ranked,
      completeCoverage,
      uniquePresent,
      uniqueSuggestionMatchesTruth,
      misrecommendation,
    },
    truth: truthReport,
    replay: {
      rows: replayRows,
      shapeCounts: replayRows.reduce((m, r) => { const k = `${r.removeIds.length}->${r.added.length}`; m[k] = (m[k] || 0) + 1; return m; }, {}),
      allReplayOk: replayRows.every((r) => r.replayOk),
      allStrictValid: replayRows.every((r) => r.replayOk && r.strictValidOk),
      allAddSnapOk: replayRows.every((r) => r.addSnapOk),
      allLockedRespected: replayRows.every((r) => r.lockedRespected),
      allUntouchedPreserved: replayRows.every((r) => r.untouchedPreserved && r.untouchedContactsPreserved),
      allNoDuplicateAddedId: replayRows.every((r) => r.noDuplicateAddedId),
      truthMatchingCandidateIds: truthCandidates.map((r) => r.id),
    },
    camera: cameraAudit?.camera ?? null,
    colorEvidence: colorAudit?.color ?? null,
    findings: [...new Set(findings)].sort(byString),
    protocolIssues,
  });

  const internal = {
    hypothesesCompact: hypotheses.map((h) => canonical({
      id: h.id, kind: h.kind, removeIds: h.removeIds,
      addParts: (h.addParts || []).map((a) => canonical({ id: a.id, part: a.part, color: a.color, at: a.at, rot: a.rot ?? 0, snap: a.snap ?? null })),
    })),
    rankingCompact: canonical({
      decision: rankingDecision,
      bestId: rankingBestId,
      rows: rankedRaw.map((r) => canonical({ id: r?.id ?? null, support: intOrNull(r?.support), regress: intOrNull(r?.regress), netPixels: Number.isFinite(r?.netPixels) ? r6(r.netPixels) : null, verdict: r?.verdict ?? null })),
    }),
  };
  return { publicArm, internal };
}

/* ─────────────────────────── scenario execution ─────────────────────────── */

function compareArms(defaultResult, extendedResult, fixture, digests, modelSha256, scene) {
  const d = defaultResult.publicArm;
  const e = extendedResult.publicArm;
  const defaultFlags = flagsFromArgs(scene.args);
  const extendedFlags = flagsFromArgs([...scene.args, '--extended']);
  const sameArgsExceptExtended = stableJson(d.cli.flags) === stableJson(defaultFlags)
    && stableJson(e.cli.flags) === stableJson(extendedFlags)
    && stableJson(extendedFlags) === stableJson([...defaultFlags, '--extended']);
  const sameInputBytes = digests.before === digests.afterDefault
    && digests.afterDefault === digests.afterExtended
    && modelSha256 === sha256Hex(fs.readFileSync(fixture.modelFile));
  const sameBudget = d.stats.trialBudget === e.stats.trialBudget
    && d.stats.stageSummary.solver.budget === e.stats.stageSummary.solver.budget
    && d.hypotheses.maxTrials === e.hypotheses.maxTrials;
  const samePartNumberDomainConstraint = stableJson(d.inputs.partNumbers) === stableJson(e.inputs.partNumbers);
  const defaultNoExtendedFields = d.camera === null && d.colorEvidence === null && d.stats.diagnostics === null && d.inputs.extended === false;
  const extendedHasFields = e.camera !== null && e.colorEvidence !== null && e.stats.diagnostics !== null && e.inputs.extended === true;
  const autoScene = !scene.args.includes('--part-numbers');
  const extendedDomain = e.stats.stageSummary.solver.domain;
  const autoDomainNotExplicit = !autoScene ? null : (
    d.inputs.partNumbers?.provided === false
    && d.inputs.partNumbers?.disclosedScope === 'automatic-catalog-domain'
    && e.inputs.partNumbers?.provided === false
    && e.inputs.partNumbers?.disclosedScope === 'automatic-catalog-domain'
    && !e.cli.flags.includes('--part-numbers')
    && extendedDomain?.source === 'auto'
    && (extendedDomain?.used === false
      ? (extendedDomain?.count === 0 && extendedDomain?.omittedByScope === 0)
      : (extendedDomain?.family === 'catalogue-evidence-selected' && extendedDomain?.exhaustive === false && extendedDomain?.omittedByScope > 0))
  );
  const hypothesisSignature = (h) => stableJson({
    kind: h.kind,
    removeIds: [...h.removeIds].sort(byString),
    addParts: h.addParts.map((a) => ({ part: a.part, color: a.color, at: a.at, rot: a.rot, snap: a.snap })).sort((x, y) => byString(stableJson(x), stableJson(y))),
  });
  const defaultSig = defaultResult.internal.hypothesesCompact.map(hypothesisSignature).sort(byString);
  const extendedSig = extendedResult.internal.hypothesesCompact.map(hypothesisSignature).sort(byString);
  const hypothesisSetSame = stableJson(defaultSig) === stableJson(extendedSig);
  const hypothesesSame = stableJson(defaultResult.internal.hypothesesCompact) === stableJson(extendedResult.internal.hypothesesCompact);
  const rankingRowsSame = stableJson(defaultResult.internal.rankingCompact) === stableJson(extendedResult.internal.rankingCompact);
  const rankingDecisionSame = d.ranking.decision === e.ranking.decision;
  const rankingBestIdSame = d.ranking.bestId === e.ranking.bestId;
  const truthRecallSame = stableJson(d.truth.truthCandidateIds) === stableJson(e.truth.truthCandidateIds);
  const structureSame = hypothesesSame && rankingRowsSame;
  const structureEquivalent = hypothesisSetSame && rankingDecisionSame && rankingBestIdSame && truthRecallSame;
  const defaultTruth = d.truth.truthCandidateIds;
  const extendedTruth = e.truth.truthCandidateIds;
  return canonical({
    sameArgsExceptExtended,
    sameInputBytes,
    sameBudget,
    samePartNumberDomainConstraint,
    defaultNoExtendedFields,
    extendedHasFields,
    autoScene,
    autoDomainNotExplicit,
    autoDomainBecameExplicit: autoScene === true && autoDomainNotExplicit !== true,
    structureSame,
    structureEquivalent,
    hypothesisSetSame,
    hypothesesSame,
    rankingRowsSame,
    rankingDecisionSame,
    rankingBestIdSame,
    truthRecallSame,
    structureDiff: structureSame ? null : canonical({
      hypothesesSame,
      rankingRowsSame,
      defaultDecision: d.ranking.decision,
      extendedDecision: e.ranking.decision,
      defaultBestId: d.ranking.bestId,
      extendedBestId: e.ranking.bestId,
      defaultTruthCandidateIds: defaultTruth,
      extendedTruthCandidateIds: extendedTruth,
      defaultHypothesisCount: d.hypotheses.count,
      extendedHypothesisCount: e.hypotheses.count,
    }),
    truthRecall: canonical({
      defaultTruthCandidateIds: defaultTruth,
      extendedTruthCandidateIds: extendedTruth,
      extendedGainedTruth: defaultTruth.length === 0 && extendedTruth.length > 0,
      extendedLostTruth: defaultTruth.length > 0 && extendedTruth.length === 0,
      defaultTruthFirstRank: d.truth.truthFirstRank,
      extendedTruthFirstRank: e.truth.truthFirstRank,
    }),
    truncation: canonical({
      defaultGlobal: d.stats.truncation.global,
      extendedGlobal: e.stats.truncation.global,
      defaultSolver: d.stats.truncation.solver,
      extendedSolver: e.stats.truncation.solver,
      defaultTrialsTruncated: d.stats.truncation.trialsTruncated,
      extendedTrialsTruncated: e.stats.truncation.trialsTruncated,
    }),
  });
}

async function runScenario(scene, scenarioRoot) {
  const baseline = buildModel(scene.baselineModel);
  const truth = buildModel(scene.truthModel);
  const expected = canonical({
    category: scene.category,
    baselineModel: scene.baselineModel,
    truthModel: scene.truthModel,
    ...truthDelta(baseline, truth),
    truthColors: truth.parts.map((p) => canonical({ id: p.id, part: p.part, color: p.color })).sort((a, b) => byString(a.id, b.id)),
    lockedIds: baseline.parts.filter((p) => p.locked === true).map((p) => p.id).sort(byString),
  });
  const root = path.join(scenarioRoot, scene.id);
  fs.mkdirSync(root, { recursive: true });
  const fixture = await writeFixture(root, scene);
  const beforeDigest = directoryDigest(root);
  const modelSha256 = sha256Hex(fs.readFileSync(fixture.modelFile));

  const defaultRun = runCli(fixture, scene.args);
  const afterDefaultDigest = directoryDigest(root);
  const extendedRun = runCli(fixture, [...scene.args, '--extended']);
  const afterExtendedDigest = directoryDigest(root);

  const common = { baseline, truth, fixture, expected, modelSha256, tmpRoot: root, scene };
  const defaultAudit = auditArm({ arm: 'default', args: scene.args, run: defaultRun, ...common });
  const extendedAudit = auditArm({ arm: 'extended', args: [...scene.args, '--extended'], run: extendedRun, ...common });

  const digests = { before: beforeDigest, afterDefault: afterDefaultDigest, afterExtended: afterExtendedDigest };
  const compare = compareArms(defaultAudit, extendedAudit, fixture, digests, modelSha256, scene);
  const unchanged = beforeDigest === afterDefaultDigest && afterDefaultDigest === afterExtendedDigest;
  const inputIssues = [];
  if (!unchanged) inputIssues.push({ code: 'input-changed', msg: 'fixture files changed while the CLI ran' });
  if (!fixture.bindingOk) inputIssues.push({ code: 'fixture-binding-failed', msg: 'photo/mask dual SHA binding was not valid before the CLI run' });
  const allIssues = [
    ...defaultAudit.publicArm.protocolIssues.map((i) => canonical({ arm: 'default', ...i })),
    ...extendedAudit.publicArm.protocolIssues.map((i) => canonical({ arm: 'extended', ...i })),
    ...inputIssues,
  ];
  if (compare.autoDomainBecameExplicit) allIssues.push({ code: 'auto-domain-became-explicit', msg: 'automatic domain was silently treated as explicit or widened to explicit' });
  if (compare.autoScene && compare.autoDomainNotExplicit === false && !compare.autoDomainBecameExplicit) {
    // already recorded above; keep explicit code only once
  }
  if (!compare.defaultNoExtendedFields) allIssues.push({ code: 'default-extended-fields', msg: 'default arm unexpectedly exposed extended fields' });
  if (!compare.extendedHasFields) allIssues.push({ code: 'extended-fields-missing', msg: 'extended arm lacks camera/colorEvidence/diagnostics fields' });
  if (!compare.sameArgsExceptExtended) allIssues.push({ code: 'arms-args-mismatch', msg: 'default and extended arms did not use the same arguments plus --extended' });
  if (!compare.sameInputBytes) allIssues.push({ code: 'arms-input-bytes-mismatch', msg: 'default and extended arms did not share identical input bytes' });
  if (!compare.sameBudget) allIssues.push({ code: 'arms-budget-mismatch', msg: 'default and extended arms did not share the same trial budget' });
  if (!compare.samePartNumberDomainConstraint) allIssues.push({ code: 'arms-domain-mismatch', msg: 'default and extended arms did not share the same part-number domain constraint' });

  const publicScenario = canonical({
    id: scene.id,
    category: scene.category,
    note: scene.note,
    synthetic: true,
    expected,
    arms: {
      default: defaultAudit.publicArm,
      extended: extendedAudit.publicArm,
    },
    compare,
    inputs: {
      modelSha256,
      allFixtureBytesUnchanged: unchanged,
      beforeDigest,
      afterDefaultDigest,
      afterExtendedDigest,
      photos: fixture.photos,
      tempFixtureCleaned: null,
    },
    safety: {
      default: defaultAudit.publicArm.safety,
      extended: extendedAudit.publicArm.safety,
      readOnly: unchanged
        && defaultAudit.publicArm.safety.applied === 0 && defaultAudit.publicArm.safety.identityAccepted === false
        && extendedAudit.publicArm.safety.applied === 0 && extendedAudit.publicArm.safety.identityAccepted === false,
      leakAuditIssues: defaultAudit.publicArm.safety.leakAuditIssues + extendedAudit.publicArm.safety.leakAuditIssues,
    },
    protocolIssues: allIssues,
  });
  return { publicScenario, internal: { defaultAudit, extendedAudit, compare, digests } };
}

/* ─────────────────────────── findings + aggregate ─────────────────────────── */

function buildScenarioFindings(scenarios) {
  const list = [];
  const push = (code, rows, extra = {}) => list.push(canonical({ code, count: rows.length, ids: rows.map((r) => r.id).sort(byString), ...extra }));
  const armScenarios = (arm) => scenarios.map((s) => ({ id: s.id, ...s.arms[arm] }));
  const dArms = armScenarios('default');
  const eArms = armScenarios('extended');
  push('cli-not-ok', scenarios.filter((s) => s.arms.default.cli.status !== 0 || s.arms.default.cli.ok !== true || s.arms.extended.cli.status !== 0 || s.arms.extended.cli.ok !== true));
  push('protocol-issue', scenarios.filter((s) => s.protocolIssues.length > 0),
    { issues: scenarios.flatMap((s) => s.protocolIssues.map((i) => canonical({ id: s.id, ...i }))).slice(0, 30) });
  push('input-changed', scenarios.filter((s) => s.inputs.allFixtureBytesUnchanged !== true));
  push('auto-domain-became-explicit', scenarios.filter((s) => s.compare.autoDomainBecameExplicit === true));
  push('structure-differs-between-arms', scenarios.filter((s) => s.compare.structureSame === false));
  push('extended-gained-truth', scenarios.filter((s) => s.compare.truthRecall.extendedGainedTruth === true));
  push('extended-lost-truth', scenarios.filter((s) => s.compare.truthRecall.extendedLostTruth === true));
  for (const [arm, rows] of [['default', dArms], ['extended', eArms]]) {
    push(`${arm}-unique-recommendation`, rows.filter((s) => s.ranking.uniquePresent === true));
    push(`${arm}-unique-recommendation-matches-truth`, rows.filter((s) => s.ranking.uniquePresent === true && s.ranking.uniqueSuggestionMatchesTruth === true));
    push(`${arm}-unique-recommendation-misrecommended`, rows.filter((s) => s.ranking.misrecommendation === true));
    push(`${arm}-truth-recovered-in-candidates`, rows.filter((s) => s.truth.truthCandidateIds.length > 0));
    push(`${arm}-truth-not-recovered`, rows.filter((s) => s.truth.truthCandidateIds.length === 0));
    push(`${arm}-global-truncated`, rows.filter((s) => s.stats.truncation.global === true));
    push(`${arm}-false-global-truncation`, rows.filter((s) => s.stats.truncation.falseGlobalSuspect === true));
    push(`${arm}-candidate-replay-failed`, rows.flatMap((s) => s.replay.rows.filter((r) => !r.replayOk || !r.strictValidOk).map((r) => ({ id: `${s.id}/${r.id}`, scenarioId: s.id }))));
    push(`${arm}-color-truth-misjudgment`, rows.filter((s) => (s.colorEvidence?.truthSummary?.misjudgments || 0) > 0));
    push(`${arm}-camera-retake-unverified`, rows.filter((s) => (s.camera?.independent?.retakePairsUnverified || 0) > 0));
    push(`${arm}-camera-indistinguishable-verified`, rows.filter((s) => (s.camera?.independent?.indistinguishableVerified || 0) > 0));
    push(`${arm}-camera-low-difference-verified`, rows.filter((s) => (s.camera?.independent?.lowDifferenceVerified || 0) > 0));
    push(`${arm}-camera-border-mismatch`, rows.filter((s) => (s.camera?.independent?.borderMismatchCount || 0) > 0));
    push(`${arm}-color-truth-correction`, rows.filter((s) => (s.colorEvidence?.truthSummary?.corrections || 0) > 0));
    push(`${arm}-color-truth-abstention`, rows.filter((s) => (s.colorEvidence?.truthSummary?.abstentions || 0) > 0));
  }
  return list;
}

function aggregate(scenarios, findings, cleaned) {
  const dArms = scenarios.map((s) => s.arms.default);
  const eArms = scenarios.map((s) => s.arms.extended);
  const countDecisions = (arms) => {
    const out = {};
    for (const a of arms) { const k = a.ranking.decision ?? 'null'; out[k] = (out[k] || 0) + 1; }
    return out;
  };
  const armHyp = (arms) => {
    const rows = arms.flatMap((a) => a.replay.rows);
    return canonical({
      total: arms.reduce((n, a) => n + a.hypotheses.count, 0),
      scenariosWithCandidates: arms.filter((a) => a.hypotheses.count > 0).length,
      replayRows: rows.length,
      replayValid: rows.filter((r) => r.replayOk && r.strictValidOk).length,
      replayFailed: rows.filter((r) => !r.replayOk || !r.strictValidOk).length,
      addSnapVerified: rows.filter((r) => r.addSnapOk).length,
      lockedRespected: rows.filter((r) => r.lockedRespected).length,
      truthMatchingCandidates: rows.filter((r) => r.truthMatch).length,
    });
  };
  const armTrunc = (arms) => canonical({
    global: arms.filter((a) => a.stats.truncation.global === true).length,
    solver: arms.filter((a) => a.stats.truncation.solver === true).length,
    evidence: arms.filter((a) => a.stats.truncation.evidence === true).length,
    ranking: arms.filter((a) => a.stats.truncation.ranking === true).length,
    trialsTruncated: arms.filter((a) => a.stats.truncation.trialsTruncated === true).length,
    domainOmission: arms.filter((a) => a.stats.truncation.domainOmittedPositive === true).length,
    diagnostics: arms.filter((a) => a.stats.truncation.diagnosticsTruncated === true).length,
    falseGlobalSuspect: arms.filter((a) => a.stats.truncation.falseGlobalSuspect === true).length,
  });
  const recList = (scenarios, armName) => scenarios
    .filter((s) => s.arms[armName].ranking.uniquePresent === true)
    .map((s) => canonical({ id: s.id, bestId: s.arms[armName].ranking.bestId, matchesTruth: s.arms[armName].ranking.uniqueSuggestionMatchesTruth === true }));
  const misList = (scenarios, armName) => scenarios
    .filter((s) => s.arms[armName].ranking.misrecommendation === true)
    .map((s) => s.id);
  // camera aggregate across extended arms
  const cams = eArms.map((a) => a.camera).filter((c) => isRecord(c));
  const camAgg = canonical({
    scenariosWithCamera: cams.length,
    retakesTotal: cams.reduce((n, c) => n + (c.retakes?.length || 0), 0),
    retakesByAction: cams.reduce((m, c) => { for (const r of c.retakes || []) m[r.action] = (m[r.action] || 0) + 1; return m; }, {}),
    retakePairsReported: cams.reduce((n, c) => n + (c.independent?.retakePairChecks?.length || 0), 0),
    retakePairsVerified: cams.reduce((n, c) => n + (c.independent?.retakePairsVerified || 0), 0),
    retakePairsUnverified: cams.reduce((n, c) => n + (c.independent?.retakePairsUnverified || 0), 0),
    indistinguishablePairsReported: cams.reduce((n, c) => n + (c.stats.retakeCounts?.indistinguishablePairs?.length || 0), 0),
    indistinguishablePairsVerified: cams.reduce((n, c) => n + (c.independent?.indistinguishableVerified || 0), 0),
    lowDifferencePairsReported: cams.reduce((n, c) => n + (c.stats.retakeCounts?.lowDifferencePairs?.length || 0), 0),
    lowDifferencePairsVerified: cams.reduce((n, c) => n + (c.independent?.lowDifferenceVerified || 0), 0),
    borderChecks: cams.reduce((n, c) => n + (c.independent?.borderChecks?.length || 0), 0),
    borderMismatches: cams.reduce((n, c) => n + (c.independent?.borderMismatchCount || 0), 0),
    overflowChecks: cams.reduce((n, c) => n + (c.independent?.overflowChecks?.length || 0), 0),
    overflowChecksPositive: cams.reduce((n, c) => n + (c.independent?.overflowChecks?.filter((x) => x.bothPositive).length || 0), 0),
    overflowSignMatches: cams.reduce((n, c) => n + (c.independent?.overflowChecks?.filter((x) => x.signMatches).length || 0), 0),
    viewsRollUndeclaredUnstable: cams.reduce((n, c) => n + (c.stats.viewCounts?.rollUndeclaredUnstable || 0), 0),
    viewsMeasuredLocked: cams.reduce((n, c) => n + (c.stats.viewCounts?.measuredLocked || 0), 0),
    viewsPhotoEdgeTouched: cams.reduce((n, c) => n + (c.stats.viewCounts?.photoEdgeTouched || 0), 0),
    viewsCandidateOverflow: cams.reduce((n, c) => n + (c.stats.viewCounts?.candidateOverflow || 0), 0),
  });
  // colour aggregate across extended arms
  const cols = eArms.map((a) => a.colorEvidence).filter((c) => isRecord(c));
  const colAgg = canonical({
    scenariosWithColorEvidence: cols.length,
    estimatesTotal: cols.reduce((n, c) => n + (c.estimates?.length || 0), 0),
    truthEstimates: cols.reduce((n, c) => n + (c.truthSummary?.truthEstimates || 0), 0),
    corrections: cols.reduce((n, c) => n + (c.truthSummary?.corrections || 0), 0),
    correctOriginal: cols.reduce((n, c) => n + (c.truthSummary?.correctOriginal || 0), 0),
    misjudgments: cols.reduce((n, c) => n + (c.truthSummary?.misjudgments || 0), 0),
    abstentions: cols.reduce((n, c) => n + (c.truthSummary?.abstentions || 0), 0),
    nonTruthEstimates: cols.reduce((n, c) => n + (c.truthSummary?.nonTruthEstimates || 0), 0),
    reasonCounts: cols.reduce((m, c) => { for (const [k, v] of Object.entries(c.truthSummary?.reasonCounts || {})) m[k] = (m[k] || 0) + v; return m; }, {}),
    truthReasonCounts: cols.reduce((m, c) => { for (const [k, v] of Object.entries(c.truthSummary?.truthReasonCounts || {})) m[k] = (m[k] || 0) + v; return m; }, {}),
    colorTruncatedScenarios: cols.filter((c) => c.stats.truncated === true).length,
    colorOmittedByBudgetTotal: cols.reduce((n, c) => n + (c.stats.omittedByBudget || 0), 0),
  });
  const compareAgg = canonical({
    scenariosSameInputBytes: scenarios.filter((s) => s.compare.sameInputBytes === true).length,
    scenariosSameArgsExceptExtended: scenarios.filter((s) => s.compare.sameArgsExceptExtended === true).length,
    scenariosSameBudget: scenarios.filter((s) => s.compare.sameBudget === true).length,
    scenariosSamePartNumberDomainConstraint: scenarios.filter((s) => s.compare.samePartNumberDomainConstraint === true).length,
    defaultNoExtendedFields: scenarios.filter((s) => s.compare.defaultNoExtendedFields === true).length,
    extendedHasFields: scenarios.filter((s) => s.compare.extendedHasFields === true).length,
    autoScenes: scenarios.filter((s) => s.compare.autoScene === true).length,
    autoDomainNotExplicit: scenarios.filter((s) => s.compare.autoScene === true && s.compare.autoDomainNotExplicit === true).length,
    autoDomainBecameExplicit: scenarios.filter((s) => s.compare.autoDomainBecameExplicit === true).map((s) => s.id),
    structureSame: scenarios.filter((s) => s.compare.structureSame === true).map((s) => s.id),
    structureEquivalent: scenarios.filter((s) => s.compare.structureEquivalent === true).map((s) => s.id),
    structureDifferent: scenarios.filter((s) => s.compare.structureSame === false).map((s) => s.id),
    extendedGainedTruth: scenarios.filter((s) => s.compare.truthRecall.extendedGainedTruth === true).map((s) => s.id),
    extendedLostTruth: scenarios.filter((s) => s.compare.truthRecall.extendedLostTruth === true).map((s) => s.id),
  });
  const safety = canonical({
    allReadOnly: scenarios.every((s) => s.safety.readOnly === true),
    allInputsUnchanged: scenarios.every((s) => s.inputs.allFixtureBytesUnchanged === true),
    allAppliedZero: scenarios.every((s) => s.arms.default.safety.applied === 0 && s.arms.extended.safety.applied === 0),
    allIdentityAcceptedFalse: scenarios.every((s) => s.arms.default.safety.identityAccepted === false && s.arms.extended.safety.identityAccepted === false),
    leakAuditIssues: scenarios.reduce((n, s) => n + (s.safety.leakAuditIssues || 0), 0),
    temporaryFixtureCleaned: cleaned,
  });
  return canonical({
    scenarioCount: scenarios.length,
    categoryCounts: scenarios.reduce((m, s) => { m[s.category] = (m[s.category] || 0) + 1; return m; }, {}),
    decisions: { default: countDecisions(dArms), extended: countDecisions(eArms) },
    hypotheses: { default: armHyp(dArms), extended: armHyp(eArms) },
    truth: {
      default: canonical({
        scenariosWithTruthCandidate: dArms.filter((a) => a.truth.truthCandidateIds.length > 0).length,
        scenariosNotRecovered: dArms.filter((a) => a.truth.truthCandidateIds.length === 0).length,
        truthFirstRanks: scenarios
          .filter((s) => s.arms.default.truth.truthFirstRank !== null)
          .map((s) => canonical({ id: s.id, truthFirstRank: s.arms.default.truth.truthFirstRank })),
      }),
      extended: canonical({
        scenariosWithTruthCandidate: eArms.filter((a) => a.truth.truthCandidateIds.length > 0).length,
        scenariosNotRecovered: eArms.filter((a) => a.truth.truthCandidateIds.length === 0).length,
        truthFirstRanks: scenarios
          .filter((s) => s.arms.extended.truth.truthFirstRank !== null)
          .map((s) => canonical({ id: s.id, truthFirstRank: s.arms.extended.truth.truthFirstRank })),
      }),
      scenariosWithTruthCandidate: {
        default: scenarios.filter((s) => s.arms.default.truth.truthCandidateIds.length > 0).map((s) => s.id),
        extended: scenarios.filter((s) => s.arms.extended.truth.truthCandidateIds.length > 0).map((s) => s.id),
      },
      scenariosNotRecovered: {
        default: scenarios.filter((s) => s.arms.default.truth.truthCandidateIds.length === 0).map((s) => s.id),
        extended: scenarios.filter((s) => s.arms.extended.truth.truthCandidateIds.length === 0).map((s) => s.id),
      },
    },
    recommendations: {
      default: { unique: recList(scenarios, 'default'), misrecommendations: misList(scenarios, 'default') },
      extended: { unique: recList(scenarios, 'extended'), misrecommendations: misList(scenarios, 'extended') },
    },
    truncation: { default: armTrunc(dArms), extended: armTrunc(eArms) },
    camera: camAgg,
    color: colAgg,
    compare: compareAgg,
    safety,
    findings: findings.map((f) => canonical({ code: f.code, count: f.count, ids: f.ids })),
    protocolIssues: scenarios.flatMap((s) => s.protocolIssues.map((i) => canonical({ id: s.id, ...i }))),
  });
}

/**
 * Run the synthetic extended benchmark suite.
 * @param {{suite?: 'quick'|'full'}} [options]
 */
export async function runBenchmark(options = {}) {
  const suite = options.suite === undefined ? 'full' : options.suite;
  if (suite !== 'quick' && suite !== 'full') throw new Error(`unknown suite: ${suite}`);
  const ids = Array.isArray(options.only)
    ? options.only.filter((id) => SCENE_BY_ID.has(id)).sort(byString)
    : [...SUITES[suite]].sort(byString);
  if (!ids.length) throw new Error('no scenarios selected');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase46-ext-bench-'));
  let cleaned = false;
  try {
    const scenarios = [];
    for (const id of ids) {
      const scene = SCENE_BY_ID.get(id);
      if (!scene) throw new Error(`unknown scenario ${id}`);
      const result = await runScenario(scene, tmpRoot);
      scenarios.push(result.publicScenario);
    }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    cleaned = !fs.existsSync(tmpRoot);
    for (const s of scenarios) {
      s.inputs.tempFixtureCleaned = cleaned;
      if (!cleaned) s.protocolIssues.push({ code: 'temp-not-cleaned', msg: 'temporary fixture directory was not removed' });
    }
    const findings = buildScenarioFindings(scenarios);
    if (!cleaned) {
      findings.push(canonical({ code: 'temp-not-cleaned', count: scenarios.length, ids: scenarios.map((s) => s.id).sort(byString) }));
    }
    const summary = aggregate(scenarios, findings, cleaned);
    const report = canonical({
      generator: GENERATOR,
      suite,
      synthetic: true,
      available: scenarios.every((s) => s.arms.default.cli.status === 0 && s.arms.default.cli.parseOk === true && s.arms.default.cli.ok === true && s.arms.default.cli.format === FORMAT
        && s.arms.extended.cli.status === 0 && s.arms.extended.cli.parseOk === true && s.arms.extended.cli.ok === true && s.arms.extended.cli.format === FORMAT),
      disclaimer: '所有场景均为合成：模型由真实 builder + 严格 validate/recompute 构造，照片与掩膜由隐藏真值的真实 LDraw 精细三角面在固定基准取景框投影生成，不是实拍、不是盲测，也不确认零件身份。每个场景在同一输入字节、同一件号域约束和同一试算预算下分别运行原模式与 --extended；真值只用于生成合成照片和独立评价，从不传给 CLI 推理。结果只测本地只读结构复核链路，不能外推到实物、真实光照、纹理、相机误差或人工掩膜。',
      methodology: canonical({
        modelConstruction: 'real createBuilder + recompute + strict validate(STRICT_OPTS) for baseline and hidden truth',
        photoProjection: 'hidden truth real LDraw fine triangles (createFineGeometryProvider + rasterizeFineView) in createBaselineProjectionFrame(baseline, ... pad:REGISTER_PAD)',
        workingSizes: [...new Set(SCENES.map((s) => s.size))].sort((a, b) => a - b),
        views: 'fixed cardinal views (az 0/90/180/270) at elevation 8 or 20, never chosen per target; duplicate-direction scenes declare the same direction twice with a different background (different SHA, identical mask)',
        shaBinding: 'photos[].sha256 = PNG bytes; photos[].foregroundMask.photoSha256 = same bytes; foregroundMask.sha256 = mask PNG bytes; re-read and verified before CLI',
        arms: {
          default: 'original review-structure CLI arguments only (no --extended)',
          extended: 'the exact same CLI arguments plus --extended; same fixture directory, same input bytes, same part-number domain constraint, same trial budget',
        },
        truthUsage: 'truth model and truth colours are used only to render synthetic photos and to evaluate returned hypotheses independently; they are never passed to the CLI',
        independentReplay: 'production recompute + strict validate(STRICT_OPTS) + snapPart/connectorPairMatches endpoint audit; added ids matched one-to-one to truth by geometry/connectors; duplicate parts never reused; colours reported separately and never used as identity confirmation',
        cameraVerification: 'independent production fine-triangle re-projection at each suggested retake direction (64x64, pad 0.25, frameModel=baseline), independent photo-border pixel counts, independent candidate off-canvas counts on the production working frame (FRAME_LONG_EDGE) with the registered warp, and independent grid max-diff checks over the camera\'s eligible non-negative-elevation / >20°-from-known directions for indistinguishable and low-difference pairs',
        colourVerification: 'each estimate is mapped to a hidden truth instance through the independent replay bijection; correction/correct-original/misjudgment/abstention are computed against the hidden truth colour (never against the candidate inherited colour)',
        temporaryDirectory: 'fresh os.tmpdir directory per run, removed in finally',
        notRealPhotography: true,
      }),
      suites: { quick: [...SUITES.quick].sort(byString), full: [...SUITES.full].sort(byString) },
      requiredCategories: [...REQUIRED_CATEGORIES],
      scenarioCatalog: SCENES.map((s) => canonical({ id: s.id, category: s.category, args: s.args, size: s.size, colorMode: s.colorMode, declaredRoll: s.declaredRoll, note: s.note })),
      scenarios,
      summary,
      findings,
      limitations: [
        '合成 LDraw 精细三角面正交投影 + 固定方位视角（el=8 或 20），不是实拍、不是盲测；不证明真实光照、纹理、相机误差、透视或人工掩膜。',
        '隐藏真值只用于生成合成照片和独立评价，从不传给 CLI；相机与颜色诊断是只读提示，不确认零件身份、不写回模型、照片或锁。',
        '自动件号域是有界证据筛选（不是全目录穷尽）；基准逐场景核验它没有被悄悄当成显式域，自动域场景仍如实截断且不产生唯一建议。',
        '颜色估计来自合成 per-part 调色板着色（带小纹理噪声）与真实 LDraw 投影，非实拍曝光/白平衡；颜色诊断不改变结构结论，也不作为身份确认。',
        '相机补拍与不可区分/低差异结论只用独立生产投影复核其几何主张；不证明真实拍摄可行、遮挡或真实相机标定。',
        '全局截断以 summary.truncation 与逐场景 stats.truncation 为准；default 与 extended 使用同一输入字节、同一件号域约束和同一试算预算，任何差异都保留在 compare 与 findings 中，不为通过而放宽阈值或挑选角度。',
        `临时夹具目录清理状态：${cleaned ? 'cleaned' : 'not-cleaned'}；findings 中的 auto-domain-became-explicit、camera-retake-unverified、color-truth-misjudgment 等计数按实际运行披露，不代表历史问题已消失。`,
      ],
    });
    return scrub(report);
  } finally {
    if (!cleaned) {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

export { SUITES, REQUIRED_CATEGORIES, SCENES, FORMAT, GENERATOR };
export default runBenchmark;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const suite = process.argv[2] || 'full';
  if (suite !== 'full' && suite !== 'quick') {
    process.stderr.write('usage: node tools/bench-structure-extended.mjs [full|quick]\n');
    process.exitCode = 2;
  } else {
    const report = await runBenchmark({ suite });
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }
}
