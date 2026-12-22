/**
 * Phase 45E — independent synthetic end-to-end benchmark for the real read-only
 * `review-structure` CLI (`cli/brickkit.mjs`).
 *
 * Only this file, `test/phase45-structure-bench.test.mjs` and `.tmp/orca45/E/`
 * logs are added by this task.  No production module, existing test, existing
 * benchmark, dist, real photo, user file, formal holdout or ledger is touched.
 * Nothing is uploaded; no model is called; no sub-agent is started.
 *
 * Experimental protocol
 * ---------------------
 *  · Fixtures are built with the real builder (`createBuilder`) and checked by
 *    `recompute` + strict `validate(..., STRICT_OPTS)` for BOTH baseline and
 *    hidden truth.  Models are asymmetric (left rail block + middle post +
 *    target region on the right of a 4x8 plate).
 *  · Photos and masks are NOT real photography: for each fixed baseline framing
 *    (`createBaselineProjectionFrame(baseline, catalog, {az, el, w:224, h:224,
 *    pad: REGISTER_PAD})`) the hidden truth model's real LDraw fine triangles
 *    (`createFineGeometryProvider` + `rasterizeFineView`) are projected to a
 *    binary foreground + a synthetic flat-shaded photo.  224 is the production
 *    `FRAME_LONG_EDGE`, so the CLI does not blocky-upscale the input.
 *  · Photo SHA-256 and mask SHA-256 are dual-bound in the manifest and checked
 *    against the real PNG bytes before the CLI runs.
 *  · Every scenario lives in its own os.tmpdir() directory, removed in finally.
 *  · The CLI is executed with real `review-structure` arguments.  The "auto"
 *    arm uses only defaults (+ --max-trials): no mode, no part-numbers, no
 *    target hint, no specially chosen angle.  The "restricted" arm passes
 *    explicit --mode and/or --part-numbers.  Both arms share the same fixed
 *    views/framing for the same scene.
 *  · Each real hypothesis returned by the CLI is independently replayed with
 *    production recompute + strict validate + pose + connector/endpoint audit.
 *    Added instance ids are matched to truth instances by geometry/connectors
 *    (one-to-one; duplicate parts are never reused).  Colors are compared only
 *    as a reported limitation, never as identity confirmation.
 *  · Misses, misrecommendations, ambiguity, truncation and zero-budget runs are
 *    reported as observed; nothing is hidden, and no threshold is relaxed.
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
import { REGISTER_PAD } from '../src/core/photos/register-views.js';
import { snapPart } from '../src/core/connectors/matching.js';
import { boxesSignature, connectorsSignature } from '../src/core/repair/group-geometry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-review-structure/1';
const GENERATOR = 'phase45-structure-review-bench/1';

/** Production working grid (FRAME_LONG_EDGE) so masks are never blocky-upscaled. */
const SIZE = 224;
const ELEVATION = 20;
const VIEWS4 = Object.freeze([
  { id: 'front', az: 0, el: ELEVATION },
  { id: 'right', az: 90, el: ELEVATION },
  { id: 'back', az: 180, el: ELEVATION },
  { id: 'left', az: 270, el: ELEVATION },
]);
const SYNTHETIC_METHOD = 'synthetic truth-model LDraw fine triangle projection (not real photography)';
const PHOTO_FG_RGB = Object.freeze([40, 120, 220]);
const PHOTO_BG_RGB = Object.freeze([245, 245, 245]);
const VARIANT_BG_RGB = Object.freeze([236, 236, 234]);
const DETERMINISTIC_VIEWS = 'fixed cardinal views (az 0/90/180/270 at elevation 20) shared by both arms and never chosen per target';

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = Object.freeze({
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
});

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : v);
const r6 = (v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v);
const intOrNull = (v) => (Number.isInteger(v) ? v : null);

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
  out = out.replace(/brickkit-phase45-structure-bench-[A-Za-z0-9_-]+/g, '<fixture>');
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

/* ─────────────────────────── fixture model construction ─────────────────────────── */

/**
 * Asymmetric base: 4x8 plate (`deck`) with a left 2x4 brick block (`railW`/`railS`)
 * and a middle post (`postA`).  The target region is on the free right side
 * (stud 24 = x6,z0; stud 25 = x6,z1; stud 28 = x7,z0; stud 29 = x7,z1).
 */
function buildModel(adds = [], lockedIds = []) {
  const b = createBuilder({ catalog, meta: { name: 'phase45-structure-bench', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 });
  b.add('3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 });
  b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
  for (const spec of adds) {
    b.add(spec.part, spec.color ?? 4, {
      id: spec.id,
      on: spec.on ?? 'deck',
      stud: spec.stud,
      step: spec.step ?? 2,
    });
  }
  const model = b.model();
  for (const id of lockedIds) {
    const part = model.parts.find((p) => isRecord(p) && p.id === id);
    if (!part) throw new Error(`benchmark fixture: locked id ${id} not in model`);
    part.locked = true;
  }
  return model;
}

const MODEL_SPECS = Object.freeze({
  plainBase: Object.freeze({ adds: [], locked: [] }),
  extraBase: Object.freeze({ adds: [{ part: '3004', id: 'x', stud: 24 }], locked: [] }),
  lockedBase: Object.freeze({ adds: [{ part: '3004', id: 'x', stud: 24 }], locked: ['x'] }),
  missingTruth: Object.freeze({ adds: [{ part: '3004', id: 't0', stud: 24 }], locked: [] }),
  r12Base: Object.freeze({ adds: [{ part: '3004', id: 'x', stud: 24 }], locked: [] }),
  r12Truth: Object.freeze({
    adds: [
      { part: '3005', id: 't1', stud: 24 },
      { part: '3005', id: 't2', on: 't1', stud: 0, step: 3 },
    ],
    locked: [],
  }),
  r21Base: Object.freeze({
    adds: [
      { part: '3005', id: 'x0', stud: 24 },
      { part: '3005', id: 'x1', stud: 25 },
    ],
    locked: [],
  }),
  r21Truth: Object.freeze({ adds: [{ part: '3005', id: 't0', stud: 28 }], locked: [] }),
  r22Base: Object.freeze({
    adds: [
      { part: '3005', id: 'x0', stud: 24 },
      { part: '3005', id: 'x1', stud: 25 },
    ],
    locked: [],
  }),
  r22Truth: Object.freeze({
    adds: [
      { part: '3005', id: 't0', stud: 28 },
      { part: '3005', id: 't1', stud: 29 },
    ],
    locked: [],
  }),
});

/** Build + production recompute + strict validate; throws on any invalid fixture. */
function checkedModel(name) {
  const spec = MODEL_SPECS[name];
  if (!spec) throw new Error(`benchmark fixture: unknown model ${name}`);
  const model = buildModel(spec.adds, spec.locked);
  recompute(model, catalog);
  const check = validate(model, catalog, STRICT_OPTS);
  if (!check || check.ok !== true || (Array.isArray(check.errors) && check.errors.length > 0)) {
    throw new Error(`benchmark fixture ${name} is not strict-valid: ${stableJson((check && check.errors) || [])}`);
  }
  if (spec.locked.length && !spec.locked.every((id) => model.parts.find((p) => p.id === id)?.locked === true)) {
    throw new Error(`benchmark fixture ${name} lost its locked flag`);
  }
  return model;
}

const compactPart = (p) => ({
  id: p.id, part: p.part, color: p.color, at: Array.isArray(p.at) ? p.at.map(r6) : null,
  rot: p.rot ?? 0, up: p.up ?? '+y', snot: p.snot ?? 0, snap: p.snap ?? null,
});

/** Ground-truth delta between the baseline and the hidden truth (for reporting only). */
function truthDelta(baseline, truth) {
  const baseIds = new Set(baseline.parts.map((p) => p.id));
  const truthIds = new Set(truth.parts.map((p) => p.id));
  return canonical({
    truthRemovedIds: baseline.parts.filter((p) => !truthIds.has(p.id)).map((p) => p.id).sort(byString),
    truthAdded: truth.parts.filter((p) => !baseIds.has(p.id)).map(compactPart),
  });
}

/* ─────────────────────────── synthetic photo + mask rendering ─────────────────────────── */

function truthFineItems(truth) {
  const provider = createFineGeometryProvider(catalog);
  const items = [];
  for (const p of truth.parts) {
    const def = catalog.parts[p.part];
    if (!def || def.occupies === false) continue;
    const wt = provider.worldTrianglesFor(p);
    if (!wt || !wt.triangles) throw new Error(`truth part ${p.id}/${p.part} has no real LDraw fine geometry`);
    items.push({ id: p.id, triangles: wt.triangles });
  }
  return items;
}

/** Render one view from truth fine triangles inside the baseline fixed frame. */
async function renderSyntheticView(baseline, truthItems, view, bgRgb = PHOTO_BG_RGB) {
  const frame = createBaselineProjectionFrame(baseline, catalog, {
    az: view.az, el: view.el, w: SIZE, h: SIZE, pad: REGISTER_PAD,
  });
  const fine = rasterizeFineView(truthItems, frame, { allowExpand: true });
  if (!fine || fine.degenerate === true || fine.rasterBoundsExceeded === true) {
    throw new Error(`synthetic view ${view.id} failed or exceeded the fixed baseline frame`);
  }
  const bits = new Uint8Array(SIZE * SIZE);
  let fg = 0;
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const lx = x - fine.offX;
      const ly = y - fine.offY;
      if (lx >= 0 && lx < fine.rw && ly >= 0 && ly < fine.rh && fine.mask[ly * fine.rw + lx]) {
        bits[y * SIZE + x] = 1;
        fg += 1;
      }
    }
  }
  if (fg <= 0 || fg >= SIZE * SIZE) throw new Error(`synthetic view ${view.id} foreground is empty or full-frame`);
  const rawPhoto = Buffer.alloc(SIZE * SIZE * 4);
  const rawMask = Buffer.alloc(SIZE * SIZE * 4);
  for (let i = 0; i < bits.length; i += 1) {
    const on = bits[i] === 1;
    const rgb = on ? PHOTO_FG_RGB : bgRgb;
    rawPhoto[i * 4] = rgb[0]; rawPhoto[i * 4 + 1] = rgb[1]; rawPhoto[i * 4 + 2] = rgb[2]; rawPhoto[i * 4 + 3] = 255;
    const mv = on ? 255 : 0;
    rawMask[i * 4] = mv; rawMask[i * 4 + 1] = mv; rawMask[i * 4 + 2] = mv; rawMask[i * 4 + 3] = 255;
  }
  const photo = await sharp(rawPhoto, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  const mask = await sharp(rawMask, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  return { photo, mask, bits, fgPixels: fg, filled: fine.filled, clipped: false };
}

function writeJsonFile(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function writeFixture(tmpRoot, baseline, truth, views, variant) {
  recompute(baseline, catalog);
  recompute(truth, catalog);
  const truthItems = truthFineItems(truth);
  const photosDir = path.join(tmpRoot, 'photos');
  const masksDir = path.join(photosDir, 'masks');
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];
  const rendered = new Map();
  for (const view of views) {
    const bg = view.bg || PHOTO_BG_RGB;
    const r = await renderSyntheticView(baseline, truthItems, view, bg);
    rendered.set(view.id, { view, ...r });
    const photoFile = `${view.id}.png`;
    const maskRel = `masks/${view.id}.png`;
    fs.writeFileSync(path.join(photosDir, photoFile), r.photo);
    fs.writeFileSync(path.join(photosDir, maskRel), r.mask);
    const photoSha = sha256Hex(r.photo);
    manifest.push({
      id: view.id, file: photoFile, kind: 'exterior', azimuth: view.az, elevation: view.el,
      width: SIZE, height: SIZE, sha256: photoSha,
      foregroundMask: {
        file: maskRel, photoSha256: photoSha, sha256: sha256Hex(r.mask),
        method: SYNTHETIC_METHOD, reviewed: true,
        note: 'synthetic truth-model LDraw fine-triangle projection at fixed baseline frame; not real photography',
      },
    });
  }
  const modelFile = path.join(tmpRoot, 'model.brick.json');
  const photosFile = path.join(tmpRoot, 'photos.json');
  writeJsonFile(modelFile, baseline);
  writeJsonFile(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });

  // Re-read the actual bytes and verify the dual SHA binding before the CLI runs.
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
  let directionControl = null;
  if (variant) {
    const base = rendered.get(variant.baseId);
    const alt = rendered.get(variant.variantId);
    if (!base || !alt) throw new Error('benchmark fixture: duplicate-direction control views missing');
    const maskEqual = sha256Hex(base.mask) === sha256Hex(alt.mask);
    let bitsEqual = base.bits.length === alt.bits.length;
    for (let i = 0; bitsEqual && i < base.bits.length; i += 1) if (base.bits[i] !== alt.bits[i]) bitsEqual = false;
    directionControl = canonical({
      kind: 'same-direction-different-sha-control',
      baseId: variant.baseId, variantId: variant.variantId,
      declaredDirectionPreserved: variant.variantView.az === variant.baseView.az
        && variant.variantView.el === variant.baseView.el,
      maskBytesIdentical: maskEqual,
      foregroundGeometryIdentical: bitsEqual,
      backgroundPixelsChanged: SIZE * SIZE - base.fgPixels,
      photoShaDiffers: sha256Hex(base.photo) !== sha256Hex(alt.photo),
    });
  }
  return {
    modelFile, photosFile, photosDir, manifest, bindings, bindingOk, directionControl,
    photos: {
      count: manifest.length,
      views: views.map((v) => canonical({ id: v.id, az: v.az, el: v.el })),
      foregroundPixels: views.map((v) => rendered.get(v.id).fgPixels),
      size: { w: SIZE, h: SIZE },
      shaBindings: bindings,
      bindingOk,
      projection: 'truth hidden model real LDraw fine triangles (createFineGeometryProvider + rasterizeFineView)',
      framing: 'createBaselineProjectionFrame(baseline, catalog, {az, el, w:224, h:224, pad:REGISTER_PAD})',
      synthetic: true,
      notRealPhotography: true,
      photoAppearance: 'flat synthetic silhouette color (not real appearance; color estimation is not evaluated from photos)',
      directionControl,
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
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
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

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const issueOf = (row, max = 200) => canonical({
  code: compactText(isRecord(row) ? row.code : '', 80),
  msg: compactText(isRecord(row) ? (row.msg || row.error || '') : '', max),
  partId: isRecord(row) && typeof row.partId === 'string' ? row.partId : undefined,
});

function summarizeIssues(rows, limit = 8) {
  return (Array.isArray(rows) ? rows : []).slice(0, limit).map((r) => issueOf(r));
}
function countIssues(rows) {
  return Array.isArray(rows) ? rows.length : 0;
}

const FORBIDDEN_KEYS = new Set([
  'owners', 'rgba', 'mask', 'maskDir', 'photoFile', 'photoSha256', 'file', 'files',
  'path', 'paths', 'dir', 'buffer', 'buffers', 'raw', 'bytes', 'frames', 'frame',
  'registration', 'contexts', 'tmp', 'temp', 'snapshot', 'edits', 'patch',
  'timestamp', 'time', 'date', 'startedAt', 'finishedAt', 'durationMs', 'model',
]);

/** Scan a JSON value for forbidden keys, binary views and path-like values. */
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
      // Arrays/objects/strings under these names must never appear in the public report.
      if (Array.isArray(item) || typeof item === 'object' || typeof item === 'string') {
        bad.push({ code: 'forbidden-field', msg: `report contains forbidden field ${key}` });
      }
    }
    auditReportLeak(item, tmpRoot, bad, depth + 1, seen);
  }
}

function extractSolverStats(stageSolver) {
  const sv = isObj(stageSolver) ? stageSolver : {};
  const trials = isObj(sv.trials) && isObj(sv.trials.values) ? sv.trials.values : (isObj(sv.trials) ? sv.trials : {});
  const counts = isObj(sv.counts) ? sv.counts : {};
  const enumeration = isObj(sv.enumeration) && isObj(sv.enumeration.values) ? sv.enumeration.values : {};
  const pickEnum = (key) => {
    if (typeof counts[key] === 'boolean' || Number.isInteger(counts[key])) return counts[key];
    if (typeof enumeration[key] === 'boolean' || Number.isInteger(enumeration[key])) return enumeration[key];
    return null;
  };
  const dom = isObj(sv.domain) ? sv.domain : {};
  const pose = isObj(counts.pose) && isObj(counts.pose.values) ? counts.pose.values : {};
  const scope = isObj(counts.scope) && isObj(counts.scope.values) ? counts.scope.values : {};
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
    reasons: Array.isArray(sv.reasons) ? sv.reasons.filter((r) => typeof r === 'string').slice(0, 12) : [],
    hypotheses: intOrNull(sv.hypotheses),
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
      kept: intOrNull(pickEnum('kept')),
      truncated: pickEnum('truncated') === true,
      poseTruncated: pose.truncated === true,
      poseOmittedDistinctLowerBound: intOrNull(pose.omittedDistinctLowerBound),
      poseOmittedCombos: intOrNull(pose.omittedCombos),
      scopeAnchorSites: isObj(scope.anchorSites) ? safeScope(scope.anchorSites) : null,
    },
  });
}
function safeScope(obj) {
  if (!isObj(obj)) return null;
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => typeof v === 'boolean' || Number.isInteger(v)));
}

function extractEvidenceStats(stageEvidence) {
  const ev = isObj(stageEvidence) ? stageEvidence : null;
  if (!ev) return null;
  const omittedVals = isObj(ev.omitted) && isObj(ev.omitted.values) ? ev.omitted.values : {};
  const residualVals = isObj(ev.residual) && isObj(ev.residual.values) ? ev.residual.values : {};
  const fineVals = isObj(ev.fineBaseline) && isObj(ev.fineBaseline.values) ? ev.fineBaseline.values : {};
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

/* ─────────────────────────── independent candidate replay / audit ─────────────────────────── */

const roundAt = (at) => (Array.isArray(at) ? at.map(r6) : at);
const normRot = (rot) => { const n = Number(rot ?? 0); return Number.isFinite(n) ? ((n % 360) + 360) % 360 : 0; };

function poseCore(part) {
  return {
    part: part.part,
    at: roundAt(part.at),
    up: typeof part.up === 'string' ? part.up : '+y',
    rot: normRot(part.rot ?? 0),
    snot: Number.isFinite(Number(part.snot)) ? Number(part.snot) : 0,
  };
}
function snapCore(part, mapId) {
  const s = part?.snap;
  if (!isObj(s)) return null;
  const out = { on: mapId(s.on), stud: Number.isInteger(s.stud) ? s.stud : 0, receptor: Number.isInteger(s.receptor) ? s.receptor : 0 };
  if (s.under === true) out.under = true;
  return out;
}
function normalizedPose(part, mapId = (x) => x) {
  return { ...poseCore(part), snap: snapCore(part, mapId) };
}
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

/** All matched connector endpoints over ordered instance pairs (ids mapped through mapId). */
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

/** One-to-one instance pairing by (part number + world boxes/connectors signature). */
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

function posePayloadForTruthMatch(part, mapId) {
  return normalizedPose(part, mapId);
}

function fullUntouchedComparable(part) {
  return canonical({
    ...poseCore(part),
    color: part.color,
    step: part.step ?? null,
    snap: snapCore(part, identityMap),
  });
}

/** Replay one hypothesis and audit it independently of the solver's own report. */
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
  let strictWarnings = [];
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

  // 1) Added parts: snap provenance via real production snapPart + matched connector endpoints.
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
      // Explicit-at additions still have to connect to at least one real endpoint.
      const rows = endpointRows(model, identityMap).filter((k) => k.includes(`"${cand.id}"`));
      if (!rows.length) {
        addSnapOk = false;
        replayIssues.push({ code: 'added-not-connected', msg: `added part ${cand.id} has neither snap nor any matched endpoint` });
      }
    }
    addInfo.push(entry);
  }

  // 2) Locked instances must remain intact (pose/part/color/step).
  const lockedIds = baseline.parts.filter((p) => p.locked === true).map((p) => p.id);
  const lockedRespected = lockedIds.every((lid) => {
    const base = baselineById.get(lid);
    const cand = candidateById.get(lid);
    return Boolean(base && cand) && !removedSet.has(lid) && !addedIds.has(lid)
      && stableJson(fullUntouchedComparable(base)) === stableJson(fullUntouchedComparable(cand));
  });
  if (!lockedRespected) replayIssues.push({ code: 'locked-instance-changed', msg: 'candidate removed or altered a locked baseline instance' });

  // 3) Untouched baseline instances remain semantically identical, and contacts among them stay intact.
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

  // 4) Compare the complete replayed candidate with hidden truth (geometry, pose via bijection, endpoints).
  const matching = matchInstances(truth.parts, model.parts);
  const sameMultiset = matching.samePhysicalMultiset;
  const poseDiffs = [];
  for (const pair of matching.pairs) {
    const truthPose = posePayloadForTruthMatch(pair.truth, identityMap);
    const candPose = posePayloadForTruthMatch(pair.candidate, (cid) => matching.cToT.get(cid) ?? cid);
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
  const row = canonical({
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
  return row;
}

/* ─────────────────────────── scenario catalogue ─────────────────────────── */

const DEFAULT_VIEWS = { kind: 'default', views: VIEWS4 };

const SCENES = Object.freeze([
  {
    id: 'extraPartRemove', category: 'extra-part', arm: 'restricted',
    baselineModel: 'extraBase', truthModel: 'plainBase',
    views: DEFAULT_VIEWS,
    args: ['--mode', 'remove', '--max-trials', '8'],
    note: 'one clearly surplus brick on a fixed asymmetric plate; restricted --mode remove',
  },
  {
    id: 'extraPartAuto', category: 'extra-part', arm: 'auto',
    baselineModel: 'extraBase', truthModel: 'plainBase',
    views: DEFAULT_VIEWS,
    args: ['--max-trials', '24'],
    note: 'same surplus brick scene, no-hint automatic default mode (no --mode, no --part-numbers)',
  },
  {
    id: 'missingPartAdd', category: 'missing-part', arm: 'restricted',
    baselineModel: 'plainBase', truthModel: 'missingTruth',
    views: DEFAULT_VIEWS,
    args: ['--mode', 'add', '--part-numbers', '3004', '--max-trials', '32'],
    note: 'one missing brick visible on the fixed plate; restricted --mode add and explicit part-number domain',
  },
  {
    id: 'missingPartAuto', category: 'missing-part', arm: 'auto',
    baselineModel: 'plainBase', truthModel: 'missingTruth',
    views: DEFAULT_VIEWS,
    args: ['--max-trials', '24'],
    note: 'same missing brick scene, no-hint automatic default mode',
  },
  {
    id: 'rebuildOneToTwo', category: 'rebuild-1to2', arm: 'restricted',
    baselineModel: 'r12Base', truthModel: 'r12Truth',
    views: DEFAULT_VIEWS,
    args: ['--mode', 'rebuild', '--part-numbers', '3004,3005', '--max-trials', '24'],
    note: 'one 1x2 brick replaced by two 1x1 bricks (second is a real new parent-child snap)',
  },
  {
    id: 'rebuildTwoToOne', category: 'rebuild-2to1', arm: 'restricted',
    baselineModel: 'r21Base', truthModel: 'r21Truth',
    views: DEFAULT_VIEWS,
    args: ['--mode', 'rebuild', '--part-numbers', '3005', '--max-trials', '24'],
    note: 'two adjacent 1x1 bricks replaced by one 1x1 brick at a new position',
  },
  {
    id: 'rebuildTwoToTwo', category: 'rebuild-2to2', arm: 'restricted',
    baselineModel: 'r22Base', truthModel: 'r22Truth',
    views: DEFAULT_VIEWS,
    args: ['--mode', 'rebuild', '--part-numbers', '3005', '--max-trials', '24'],
    note: 'two adjacent 1x1 bricks replaced by two 1x1 bricks at new positions',
  },
  {
    id: 'correctBaseline', category: 'correct-baseline', arm: 'auto',
    baselineModel: 'plainBase', truthModel: 'plainBase',
    views: DEFAULT_VIEWS,
    args: ['--max-trials', '24'],
    note: 'negative control: baseline equals truth; no mismatch should be reported or recommended',
  },
  {
    id: 'lockedTarget', category: 'locked-target', arm: 'restricted',
    baselineModel: 'lockedBase', truthModel: 'plainBase',
    views: DEFAULT_VIEWS,
    args: ['--mode', 'remove', '--max-trials', '8'],
    note: 'surplus brick carries an explicit real lock; candidates must never remove/alter it',
  },
  {
    id: 'singleView', category: 'single-view', arm: 'restricted',
    baselineModel: 'extraBase', truthModel: 'plainBase',
    views: { kind: 'single', views: [{ id: 'front', az: 0, el: ELEVATION }] },
    args: ['--mode', 'remove', '--max-trials', '8'],
    note: 'only one registered view: must not reach a unique recommendation',
  },
  {
    id: 'duplicateDirection', category: 'duplicate-direction', arm: 'restricted',
    baselineModel: 'extraBase', truthModel: 'plainBase',
    views: {
      kind: 'duplicate-direction',
      views: [
        { id: 'front', az: 0, el: ELEVATION },
        { id: 'frontSameDirection', az: 0, el: ELEVATION, bg: VARIANT_BG_RGB },
      ],
      control: { baseId: 'front', variantId: 'frontSameDirection' },
    },
    args: ['--mode', 'remove', '--max-trials', '8'],
    note: 'two photos declare the same direction; background-only pixels differ (different SHA, identical geometry/mask)',
  },
  {
    id: 'zeroBudget', category: 'zero-budget', arm: 'restricted',
    baselineModel: 'extraBase', truthModel: 'plainBase',
    views: DEFAULT_VIEWS,
    args: ['--mode', 'remove', '--max-trials', '0'],
    note: 'maxTrials=0: solver must be skipped and no hypothesis/recommendation produced',
  },
  {
    id: 'smallBudgetTruncated', category: 'small-budget-truncation', arm: 'restricted',
    baselineModel: 'plainBase', truthModel: 'missingTruth',
    views: DEFAULT_VIEWS,
    args: ['--mode', 'add', '--part-numbers', '3004,3005,3003', '--max-trials', '2'],
    note: 'small trial budget over a larger explicit design domain: must disclose truncation and not recommend uniquely',
  },
]);

const SUITES = Object.freeze({
  quick: Object.freeze([
    'extraPartRemove', 'extraPartAuto', 'missingPartAdd', 'correctBaseline',
    'lockedTarget', 'singleView', 'duplicateDirection', 'zeroBudget', 'smallBudgetTruncated',
  ]),
  full: Object.freeze(SCENES.map((s) => s.id)),
});

const SCENE_BY_ID = new Map(SCENES.map((s) => [s.id, s]));
const REQUIRED_CATEGORIES = Object.freeze([
  'extra-part', 'missing-part', 'rebuild-1to2', 'rebuild-2to1', 'rebuild-2to2',
  'correct-baseline', 'locked-target', 'single-view', 'duplicate-direction',
  'zero-budget', 'small-budget-truncation',
]);

/* ─────────────────────────── scenario execution ─────────────────────────── */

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
    && truncation.truncationIssueWarning !== true;
}

async function runScenario(scene, scenarioRoot) {
  const baseline = checkedModel(scene.baselineModel);
  const truth = checkedModel(scene.truthModel);
  const expected = canonical({
    category: scene.category,
    baselineModel: scene.baselineModel,
    truthModel: scene.truthModel,
    ...truthDelta(baseline, truth),
    lockedIds: baseline.parts.filter((p) => p.locked === true).map((p) => p.id).sort(byString),
  });
  const root = path.join(scenarioRoot, scene.id);
  fs.mkdirSync(root, { recursive: true });
  const views = scene.views.views;
  const variant = scene.views.kind === 'duplicate-direction'
    ? {
        baseId: scene.views.control.baseId,
        variantId: scene.views.control.variantId,
        baseView: views.find((v) => v.id === scene.views.control.baseId),
        variantView: views.find((v) => v.id === scene.views.control.variantId),
      }
    : null;

  const fixture = await writeFixture(root, baseline, truth, views, variant);
  const beforeDigest = directoryDigest(root);
  const modelSha256 = sha256Hex(fs.readFileSync(fixture.modelFile));
  const cli = runCli(fixture, scene.args);
  const afterDigest = directoryDigest(root);
  const unchanged = beforeDigest === afterDigest;

  const protocolIssues = [];
  const addIssue = (code, msg) => protocolIssues.push({ code, msg: compactText(msg, 240) });

  const report = cli.json;
  const cliSummary = canonical({
    command: 'review-structure',
    flags: flagsFromArgs(scene.args),
    status: cli.status,
    parseOk: cli.parseOk,
    ok: report?.ok ?? null,
    format: report?.format ?? null,
    errors: summarizeIssues(report?.errors),
    warningsCount: countIssues(report?.warnings),
    warnings: summarizeIssues(report?.warnings, 6),
    ...(cli.parseOk ? {} : { stderr: scrubText(cli.stderr), stdoutSample: scrubText(cli.stdoutSample) }),
  });

  const modeExpected = flagValueOf(scene.args, '--mode') || 'auto';
  const maxTrialsExpected = Number(flagValueOf(scene.args, '--max-trials') ?? 24);
  const partNumbersFlag = flagValueOf(scene.args, '--part-numbers');
  const partNumbersExpected = partNumbersFlag ? [...new Set(partNumbersFlag.split(',').map((s) => s.trim()))] : null;

  if (cli.status !== 0) addIssue('cli-exit-nonzero', `CLI exited ${cli.status}`);
  if (!cli.parseOk || !isRecord(report)) addIssue('cli-parse-failed', 'CLI did not emit a JSON report object');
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
    auditReportLeak(report, root, leakBad);
    for (const leak of leakBad.slice(0, 6)) addIssue(leak.code, leak.msg);
  }
  if (!unchanged) addIssue('input-changed', 'fixture files changed while the CLI ran');
  if (!fixture.bindingOk) addIssue('fixture-binding-failed', 'photo/mask dual SHA binding was not valid before the CLI run');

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
        addIssue('part-numbers-input-mismatch', 'report.stat.inputs.partNumbers.values do not match the requested explicit domain');
      }
      if (pnEcho?.disclosedScope !== 'explicit-part-numbers') addIssue('part-numbers-scope-invalid', 'explicit domain was not disclosed as explicit-part-numbers');
    } else if (!pnProvided && pnEcho?.disclosedScope !== 'automatic-catalog-domain') {
      addIssue('part-numbers-scope-invalid', 'default domain was not disclosed as automatic-catalog-domain');
    }
  }

  /* ── stage/summary extraction ── */
  const stats = isRecord(report?.stats) ? report.stats : {};
  const stagesRaw = isRecord(stats.stages) ? stats.stages : {};
  const solver = extractSolverStats(stagesRaw.solver);
  const evidence = extractEvidenceStats(stagesRaw.evidence);
  const rankingStage = isRecord(stagesRaw.ranking) ? stagesRaw.ranking : null;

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
    truncationIssueWarning,
    solverReasons: solver.reasons,
  });
  truncation.falseGlobalSuspect = detectFalseGlobalTruncation(truncation);

  /* ── hypotheses from the real CLI report ── */
  const hypotheses = Array.isArray(report?.hypotheses) ? report.hypotheses : [];
  const hypIds = hypotheses.map((h) => (isRecord(h) ? h.id : null));
  const hypIdSet = new Set(hypIds);
  const byKind = { add: 0, remove: 0, rebuild: 0 };
  for (const h of hypotheses) {
    if (isRecord(h) && byKind[h.kind] !== undefined) byKind[h.kind] += 1;
  }
  if (!Array.isArray(report?.hypotheses)) addIssue('hypotheses-invalid', 'report.hypotheses must be an array');
  if (hypotheses.length > maxTrialsExpected) addIssue('hypothesis-budget-exceeded', `hypotheses ${hypotheses.length} > maxTrials ${maxTrialsExpected}`);
  if (hypIdSet.size !== hypIds.length || hypIds.some((id) => typeof id !== 'string')) {
    addIssue('hypothesis-id-invalid', 'hypothesis ids must be unique strings');
  }
  if (solver.evaluated === null || solver.evaluated < 0 || solver.evaluated > maxTrialsExpected) {
    addIssue('stats-evaluated-invalid', `stages.solver.evaluated=${solver.evaluated} is not an integer in 0..${maxTrialsExpected}`);
  }

  // Mode/kinds/part-reference checks (mirroring the CLI contract, independently).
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

  /* ── independent replay of every returned hypothesis ── */
  const replayRows = hypotheses.map((h) => auditHypothesis(baseline, truth, h));
  const replayById = new Map(replayRows.map((r) => [r.id, r]));
  const shapeCounts = {};
  for (const row of replayRows) {
    const key = `${row.removeIds.length}->${row.added.length}`;
    shapeCounts[key] = (shapeCounts[key] || 0) + 1;
  }
  for (const row of replayRows) {
    if (!row.replayOk) addIssue('candidate-replay-failed', `hypothesis ${row.id} failed strict replay/validate`);
    if (!row.addSnapOk) addIssue('candidate-snap-invalid', `hypothesis ${row.id} added part snap/interface was not verified`);
    if (!row.lockedRespected) addIssue('locked-violation', `hypothesis ${row.id} altered a locked instance`);
    if (!row.untouchedPreserved || !row.untouchedContactsPreserved) addIssue('untouched-changed', `hypothesis ${row.id} changed an untouched baseline instance/contact`);
    if (!row.noDuplicateAddedId) addIssue('candidate-id-invalid', `hypothesis ${row.id} added id collides/duplicates`);
  }

  /* ── ranking / recommendation honesty ── */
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
  if (!rankedUnique || !rankedAllKnown) addIssue('ranking-coverage-invalid', 'ranked coverage is not well-formed');
  if (rankingDecision !== 'review-candidate' && completeCoverage === false && rankedIds.length > 0 && !truncation.ranking) {
    addIssue('ranking-coverage-invalid', 'partial ranking without disclosed truncation');
  }
  const uniquePresent = rankingDecision === 'review-candidate' && typeof rankingBestId === 'string';
  const uniqueRow = uniquePresent ? replayById.get(rankingBestId) ?? null : null;
  if (uniquePresent) {
    if (truncation.global || truncation.solver || truncation.evidence || truncation.ranking
      || truncation.trialsTruncated || truncation.enumerationTruncated || domainOmittedPositive || evidenceOmittedPositive) {
      addIssue('ranking-truncated-unique', 'unique recommendation was emitted although a truncation signal is present');
    }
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
      addedParts: recoveredCandidate.added.map((a) => canonical({ id: a.id, part: a.part, at: a.at, rot: a.rot, snap: a.snap })),
      poseDiffCount: recoveredCandidate.poseDiffCount,
      interfaceErrorCount: recoveredCandidate.interfaceErrorCount,
      interfaceMissing: recoveredCandidate.interfaceMissing,
      interfaceExtra: recoveredCandidate.interfaceExtra,
      colorMismatchCount: recoveredCandidate.colorMismatchCount,
      colorMismatchSample: recoveredCandidate.colorMismatchSample,
    }) : null,
  });

  /* ── scenario-specific protocol expectations (evidence honesty, never asserting success) ── */
  if (scene.id === 'zeroBudget') {
    if (solver.skipped !== true || solver.skipReason !== 'zero-budget' || hypotheses.length !== 0
      || report?.ranking?.decision === 'review-candidate' || report?.ranking?.bestId !== null) {
      addIssue('zero-budget-not-skipped', 'maxTrials=0 must skip the solver and emit no hypothesis/recommendation');
    }
    if (!(Array.isArray(report?.ranking?.reasons) && report.ranking.reasons.includes('zero-budget'))) {
      addIssue('zero-budget-reason-missing', 'zero-budget reason was not disclosed');
    }
  }
  if (truncation.global === true && report?.ranking?.bestId !== null && report?.ranking?.bestId !== undefined) {
    addIssue('global-truncated-best-id', 'global truncation must force bestId null');
  }
  if (truncation.global === true && rankingDecision === 'review-candidate') {
    addIssue('global-truncated-unique', 'global truncation must not leave decision review-candidate');
  }

  const findings = [];
  if (truncation.falseGlobalSuspect) findings.push('global-truncated-without-stage-truncation');
  if (rankingStage?.decision === 'review-candidate' && rankingDecision !== 'review-candidate') findings.push('ranking-unique-demoted-after-stage');
  if (uniquePresent && uniqueSuggestionMatchesTruth) findings.push('unique-recommendation-matches-truth');
  if (misrecommendation) findings.push('unique-recommendation-misrecommended');
  if (truthCandidates.length > 0) findings.push('truth-recovered-in-candidates');
  if (truthReport.truthFirstRank === 1) findings.push('truth-first-rank');
  if (truthCandidates.length === 0 && ['extra-part', 'missing-part', 'rebuild-1to2', 'rebuild-2to1', 'rebuild-2to2'].includes(scene.category)) findings.push('truth-not-recovered');
  if (scene.category === 'correct-baseline' && uniquePresent) findings.push('correct-baseline-unique');
  if (scene.category === 'locked-target' && uniquePresent) findings.push('locked-target-unique');
  if (scene.category === 'single-view' && uniquePresent) findings.push('single-view-unique');
  if (scene.category === 'duplicate-direction' && uniquePresent) findings.push('duplicate-direction-unique');
  if (truncation.global) findings.push('global-truncated');
  if (truncation.solver) findings.push('solver-truncated');
  if (truncation.evidence) findings.push('evidence-truncated');
  if (truncation.trialsTruncated) findings.push('trial-budget-truncated');
  if (truncation.domainOmittedPositive) findings.push('domain-omission');
  if (uniquePresent && scene.category !== 'correct-baseline' && scene.category !== 'locked-target'
    && scene.category !== 'single-view' && scene.category !== 'duplicate-direction') findings.push('unique-recommendation');
  if (scene.id === 'smallBudgetTruncated' && !(truncation.global || truncation.solver || truncation.trialsTruncated || truncation.evidence || truncation.ranking)) {
    addIssue('small-budget-not-truncated', 'small-budget scenario did not disclose any truncation signal');
  }

  return scrub(canonical({
    id: scene.id,
    category: scene.category,
    arm: scene.arm,
    note: scene.note,
    synthetic: true,
    expected,
    cli: cliSummary,
    inputs: {
      modelSha256,
      modelFileUnchanged: unchanged,
      allFixtureBytesUnchanged: unchanged,
      beforeDigest,
      afterDigest,
      photos: fixture.photos,
      tempFixtureCleaned: null, // filled by runBenchmark after finally
    },
    safety: {
      applied: report?.applied ?? null,
      identityAccepted: report?.identityAccepted ?? null,
      readOnly: unchanged && report?.applied === 0 && report?.identityAccepted === false,
      leakAuditIssues: protocolIssues.filter((i) => i.code === 'path-leak' || i.code === 'forbidden-field' || i.code === 'buffer-leak').length,
    },
    stats: {
      globalTruncated: truncation.global,
      reviewBudget: intOrNull(stats.reviewBudget),
      trialBudget: intOrNull(stats.trialBudget),
      contexts: intOrNull(stats.contexts),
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
      reasons: Array.isArray(report?.ranking?.reasons) ? report.ranking.reasons.slice(0, 10) : [],
      ranked,
      completeCoverage,
      uniquePresent,
      uniqueSuggestionMatchesTruth,
      misrecommendation,
    },
    truth: truthReport,
    replay: {
      rows: replayRows,
      shapeCounts: canonical(shapeCounts),
      allReplayOk: replayRows.every((r) => r.replayOk),
      allStrictValid: replayRows.every((r) => r.replayOk && r.strictValidOk),
      allAddSnapOk: replayRows.every((r) => r.addSnapOk),
      allLockedRespected: replayRows.every((r) => r.lockedRespected),
      allUntouchedPreserved: replayRows.every((r) => r.untouchedPreserved && r.untouchedContactsPreserved),
      allNoDuplicateAddedId: replayRows.every((r) => r.noDuplicateAddedId),
      truthMatchingCandidateIds: truthCandidates.map((r) => r.id),
    },
    findings: [...new Set(findings)].sort(byString),
    protocolIssues,
  }));
}

function buildScenarioFindings(scenarios) {
  const list = [];
  const push = (code, rows, extra = {}) => list.push(canonical({ code, count: rows.length, ids: rows.map((r) => r.id).sort(byString), ...extra }));
  push('cli-not-ok', scenarios.filter((s) => s.cli.status !== 0 || s.cli.ok !== true || s.cli.format !== FORMAT));
  push('protocol-issue', scenarios.filter((s) => s.protocolIssues.length > 0),
    { issues: scenarios.flatMap((s) => s.protocolIssues.map((i) => canonical({ id: s.id, ...i }))).slice(0, 20) });
  push('input-changed', scenarios.filter((s) => s.inputs.allFixtureBytesUnchanged !== true));
  push('unique-recommendation', scenarios.filter((s) => s.ranking.uniquePresent === true));
  push('unique-recommendation-matches-truth', scenarios.filter((s) => s.ranking.uniquePresent === true && s.ranking.uniqueSuggestionMatchesTruth === true));
  push('unique-recommendation-misrecommended', scenarios.filter((s) => s.ranking.misrecommendation === true));
  push('truth-recovered-in-candidates', scenarios.filter((s) => s.truth.truthCandidateIds.length > 0));
  push('truth-first-rank', scenarios.filter((s) => s.truth.truthFirstRank === 1));
  push('truth-not-recovered', scenarios.filter((s) => s.truth.truthCandidateIds.length === 0));
  push('zero-candidates', scenarios.filter((s) => s.hypotheses.count === 0));
  push('non-empty-candidates', scenarios.filter((s) => s.hypotheses.count > 0));
  push('candidate-replay-valid', scenarios.flatMap((s) => s.replay.rows.filter((r) => r.replayOk && r.strictValidOk).map((r) => ({ id: `${s.id}/${r.id}`, scenarioId: s.id }))));
  push('candidate-replay-failed', scenarios.flatMap((s) => s.replay.rows.filter((r) => !r.replayOk || !r.strictValidOk).map((r) => ({ id: `${s.id}/${r.id}`, scenarioId: s.id }))));
  push('global-truncated', scenarios.filter((s) => s.stats.truncation.global === true));
  push('global-truncated-without-stage-truncation', scenarios.filter((s) => s.stats.truncation.falseGlobalSuspect === true));
  push('solver-truncated', scenarios.filter((s) => s.stats.truncation.solver === true));
  push('evidence-truncated', scenarios.filter((s) => s.stats.truncation.evidence === true));
  push('trial-budget-truncated', scenarios.filter((s) => s.stats.truncation.trialsTruncated === true));
  push('domain-omission', scenarios.filter((s) => s.stats.truncation.domainOmittedPositive === true));
  push('ranking-unique-demoted-after-stage', scenarios.filter((s) => s.findings.includes('ranking-unique-demoted-after-stage')));
  push('correct-baseline-unique', scenarios.filter((s) => s.findings.includes('correct-baseline-unique')));
  push('locked-target-unique', scenarios.filter((s) => s.findings.includes('locked-target-unique')));
  push('single-view-unique', scenarios.filter((s) => s.findings.includes('single-view-unique')));
  push('duplicate-direction-unique', scenarios.filter((s) => s.findings.includes('duplicate-direction-unique')));
  push('correct-baseline-flagged-hypotheses', scenarios.filter((s) => s.category === 'correct-baseline' && s.hypotheses.count > 0));
  push('locked-candidates-touching-locked', scenarios.filter((s) => s.replay.rows.some((r) => !r.lockedRespected)));
  return list;
}

function aggregate(scenarios) {
  const totalHypotheses = scenarios.reduce((n, s) => n + s.hypotheses.count, 0);
  const replayRows = scenarios.flatMap((s) => s.replay.rows);
  const statusCounts = {};
  for (const s of scenarios) {
    const key = s.ranking.decision ?? 'null';
    statusCounts[key] = (statusCounts[key] || 0) + 1;
  }
  const arms = { auto: 0, restricted: 0 };
  for (const s of scenarios) arms[s.arm] = (arms[s.arm] || 0) + 1;
  const candidateShapes = {};
  for (const s of scenarios) {
    for (const row of s.replay.rows) {
      const key = `${row.removeIds.length}->${row.added.length}`;
      candidateShapes[key] = (candidateShapes[key] || 0) + 1;
    }
  }
  const rebuildScenarioIds = ['rebuildOneToTwo', 'rebuildTwoToOne', 'rebuildTwoToTwo'];
  const rebuildCoverage = {};
  for (const shape of ['1->2', '2->1', '2->2']) {
    rebuildCoverage[shape] = scenarios
      .filter((s) => rebuildScenarioIds.includes(s.id) && (s.replay.shapeCounts[shape] || 0) > 0)
      .map((s) => s.id)
      .sort(byString);
  }
  return canonical({
    scenarioCount: scenarios.length,
    armCounts: arms,
    candidateShapes,
    rebuildCoverage,
    categoryCounts: scenarios.reduce((m, s) => { m[s.category] = (m[s.category] || 0) + 1; return m; }, {}),
    decisions: statusCounts,
    hypotheses: {
      total: totalHypotheses,
      scenariosWithCandidates: scenarios.filter((s) => s.hypotheses.count > 0).length,
      replayRows: replayRows.length,
      replayValid: replayRows.filter((r) => r.replayOk && r.strictValidOk).length,
      replayFailed: replayRows.filter((r) => !r.replayOk || !r.strictValidOk).length,
      addSnapVerified: replayRows.filter((r) => r.addSnapOk).length,
      lockedRespected: replayRows.filter((r) => r.lockedRespected).length,
      truthMatchingCandidates: replayRows.filter((r) => r.truthMatch).length,
    },
    truth: {
      scenariosWithTruthCandidate: scenarios.filter((s) => s.truth.truthCandidateIds.length > 0).map((s) => s.id),
      scenariosWithTruthFirstRank: scenarios.filter((s) => s.truth.truthFirstRank === 1).map((s) => s.id),
      truthFirstRanks: scenarios
        .filter((s) => s.truth.truthFirstRank !== null)
        .map((s) => canonical({ id: s.id, truthFirstRank: s.truth.truthFirstRank })),
      scenariosNotRecovered: scenarios.filter((s) => s.truth.truthCandidateIds.length === 0).map((s) => s.id),
    },
    recommendations: {
      unique: scenarios.filter((s) => s.ranking.uniquePresent === true).map((s) => canonical({
        id: s.id, bestId: s.ranking.bestId, matchesTruth: s.ranking.uniqueSuggestionMatchesTruth === true,
      })),
      uniqueMatchesTruth: scenarios.filter((s) => s.ranking.uniquePresent === true && s.ranking.uniqueSuggestionMatchesTruth === true).map((s) => s.id),
      misrecommendations: scenarios.filter((s) => s.ranking.misrecommendation === true).map((s) => s.id),
    },
    truncation: {
      global: scenarios.filter((s) => s.stats.truncation.global === true).map((s) => s.id),
      solver: scenarios.filter((s) => s.stats.truncation.solver === true).map((s) => s.id),
      evidence: scenarios.filter((s) => s.stats.truncation.evidence === true).map((s) => s.id),
      ranking: scenarios.filter((s) => s.stats.truncation.ranking === true).map((s) => s.id),
      trialsTruncated: scenarios.filter((s) => s.stats.truncation.trialsTruncated === true).map((s) => s.id),
      domainOmission: scenarios.filter((s) => s.stats.truncation.domainOmittedPositive === true).map((s) => s.id),
      falseGlobalSuspect: scenarios.filter((s) => s.stats.truncation.falseGlobalSuspect === true).map((s) => s.id),
    },
    zeroBudget: scenarios.filter((s) => s.category === 'zero-budget').map((s) => canonical({
      id: s.id, skipped: s.stats.stageSummary.solver.skipped === true, skipReason: s.stats.stageSummary.solver.skipReason,
      hypotheses: s.hypotheses.count, decision: s.ranking.decision, bestId: s.ranking.bestId,
    })),
    safety: {
      allReadOnly: scenarios.every((s) => s.safety.readOnly === true),
      allInputsUnchanged: scenarios.every((s) => s.inputs.allFixtureBytesUnchanged === true),
      allAppliedZero: scenarios.every((s) => s.safety.applied === 0),
      allIdentityAcceptedFalse: scenarios.every((s) => s.safety.identityAccepted === false),
      leakAuditIssues: scenarios.reduce((n, s) => n + (s.safety.leakAuditIssues || 0), 0),
    },
    protocolIssues: scenarios.flatMap((s) => s.protocolIssues.map((i) => canonical({ id: s.id, ...i }))),
  });
}

/**
 * Run the synthetic benchmark suite.
 * @param {{suite?: 'quick'|'full'}} [options]
 */
export async function runBenchmark(options = {}) {
  const suite = options.suite === undefined ? 'full' : options.suite;
  if (suite !== 'quick' && suite !== 'full') throw new Error(`unknown suite: ${suite}`);
  const ids = [...SUITES[suite]].sort(byString);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase45-structure-bench-'));
  let cleaned = false;
  try {
    const scenarios = [];
    for (const id of ids) {
      const scene = SCENE_BY_ID.get(id);
      if (!scene) throw new Error(`unknown scenario ${id}`);
      scenarios.push(await runScenario(scene, tmpRoot));
    }
    const findings = buildScenarioFindings(scenarios);
    const summary = aggregate(scenarios);
    const report = canonical({
      generator: GENERATOR,
      suite,
      synthetic: true,
      available: scenarios.every((s) => s.cli.status === 0 && s.cli.parseOk === true && s.cli.ok === true && s.cli.format === FORMAT),
      disclaimer: '所有场景均为合成：模型由真实 builder + 严格 validate/recompute 构造，照片与掩膜由隐藏真值的真实 LDraw 精细三角面在固定基准取景框投影生成，不是实拍、不是盲测，也不确认零件身份。结果只测本地只读结构复核链路，不能外推到实物、真实光照、纹理、相机误差或人工掩膜。',
      methodology: canonical({
        modelConstruction: 'real createBuilder + recompute + strict validate(STRICT_OPTS) for baseline and hidden truth',
        photoProjection: 'hidden truth real LDraw fine triangles (createFineGeometryProvider + rasterizeFineView) in createBaselineProjectionFrame(baseline, ... pad:REGISTER_PAD)',
        workingSize: { w: SIZE, h: SIZE, note: 'matches production FRAME_LONG_EDGE 224 so masks are not blocky-upscaled' },
        views: DETERMINISTIC_VIEWS,
        elevations: ELEVATION,
        shaBinding: 'photos[].sha256 = PNG bytes; photos[].foregroundMask.photoSha256 = same bytes; foregroundMask.sha256 = mask PNG bytes; re-read and verified before CLI',
        arms: {
          auto: 'default mode + --max-trials only (no --mode, no --part-numbers, no target hint, no specially chosen angle)',
          restricted: 'explicit --mode and/or --part-numbers with the same fixed views/baseline framing',
        },
        independentReplay: 'production recompute + strict validate(STRICT_OPTS) + pose + connectorPairMatches endpoint audit; added ids matched one-to-one to truth by geometry/connectors; duplicate parts never reused; colors reported only as limitation',
        temporaryDirectory: 'fresh os.tmpdir directory per run, removed in finally',
        notRealPhotography: true,
      }),
      suites: { quick: [...SUITES.quick].sort(byString), full: [...SUITES.full].sort(byString) },
      requiredCategories: [...REQUIRED_CATEGORIES],
      scenarioCatalog: SCENES.map((s) => canonical({ id: s.id, category: s.category, arm: s.arm, note: s.note })),
      scenarios,
      summary,
      findings,
      limitations: [
        '合成 LDraw 精细三角面正交投影 + 固定四方位视角（el=20），不是实拍、不是盲测；不证明真实光照、纹理、相机误差、透视或人工掩膜。',
        '新增件的色号来自父件或被移除件的继承估计（stats.colorEstimated），照片外观只是单色轮廓占位，不能从照片恢复颜色；颜色不参加结构匹配，颜色不一致只作限制披露，不作为真值匹配条件。',
        '自动臂使用默认自动件号域（有界 24 个常用砖/板）并会被如实披露为有界；本基准不把自动域按全目录解释，也不为通过而给自动臂加 --mode/--part-numbers/目标提示/挑角度。',
        '独立回放只验证候选在本地生产校验、位姿、连接器与端点层面的可回放性；不确认零件身份、不代表实物验收，也不写回任何文件。',
        `全局截断以 summary.truncation 与逐场景 stats.truncation 为准；findings 中 global-truncated-without-stage-truncation 的当前计数为 ${findings.find((f) => f.code === 'global-truncated-without-stage-truncation')?.count ?? 0}，该计数按当前实际统计披露全局截断为真但阶段截断标记与省略计数均为零的异常场景数，不代表历史现象已被本次观察到。`,
      ],
    });
    // Attach temp-cleaned flags after leaving the try/finally body.
    const finalizeCleaned = () => {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
      cleaned = !fs.existsSync(tmpRoot);
      for (const s of report.scenarios) {
        s.inputs.tempFixtureCleaned = cleaned;
        if (!cleaned) s.protocolIssues.push({ code: 'temp-not-cleaned', msg: 'temporary fixture directory was not removed' });
      }
      report.summary.temporaryFixtureCleaned = cleaned;
      report.summary.safety.temporaryFixtureCleaned = cleaned;
      if (!cleaned) {
        report.findings.push(canonical({ code: 'temp-not-cleaned', count: report.scenarios.length, ids: report.scenarios.map((s) => s.id).sort(byString) }));
      }
    };
    finalizeCleaned();
    // recompute protocol summary after attaching the temp flag
    report.summary.protocolIssues = report.scenarios.flatMap((s) => s.protocolIssues.map((i) => canonical({ id: s.id, ...i })));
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
    process.stderr.write('usage: node tools/bench-structure-review.mjs [full|quick]\n');
    process.exitCode = 2;
  } else {
    const report = await runBenchmark({ suite });
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }
}
