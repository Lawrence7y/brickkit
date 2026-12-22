/**
 * Phase 44D v2 — independent checks for gated multi-direction silhouette
 * evidence driven cross-footprint candidate expansion in the real
 * `review-part-hypotheses --auto-targets --adaptive --disambiguate` path.
 *
 * Synthetic fixtures only: photos/masks are analytic orthographic projections
 * of the truth model's real LDraw triangles; all live in os.tmpdir() and are
 * removed in `after`.  Every CLI invocation receives ONLY model/photos/masks +
 * automatic flags (no target id, alternatives, part hint or truth).  Truth is
 * used by the harness only to render fixtures and to replay results.
 *
 * v2 corrections covered here: trigger proof uses the real catalog enumerator
 * + adaptiveRounds at the real budget, exhaustible same-footprint families do
 * not scan or add fields, the first round keeps original same-footprint
 * coverage, cleaned display copies/malformed/out-of-budget data cannot reach
 * the solver or change truncation, non-adaptive/explicit/zero-budget paths stay
 * clean, >32 independent groups are all evaluated and disclosed, and the
 * original positive/abstention/duplicate/generalization/low-budget checks hold.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

import { createBuilder } from '../src/core/builder.js';
import {
  mergeCatalogParts, validate, recompute, partConnectors, connectorPairMatches,
} from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import {
  createBaselineProjectionFrame, projectVisibleOwnersWithFrame,
} from '../src/core/repair/visibility.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView } from '../src/core/photos/fine-part-raster.js';
import { REGISTER_PAD, buildWarpTransformStep } from '../src/core/photos/register-views.js';
import { loadFreshCorrectionContext } from '../src/core/repair/suggest-corrections.js';
import { selectReviewTargets } from '../src/core/photos/select-review-targets.js';
import { solvePartHypotheses } from '../src/core/repair/part-hypotheses.js';
import {
  shapeEvidenceCandidates, shapeEvidenceNeeded, sameFootprintDomainState,
} from '../src/core/repair/part-hypotheses-shape-evidence.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const SIZE = 224;
const MAX_TRIALS = 24;
const MAX_RETAKES = 3;
const SYNTHETIC_METHOD = 'synthetic truth-model LDraw triangle projection (not real photography)';
const IDENTITY_TRANSFORM = Object.freeze({ scale: 1, dx: 0, dy: 0, roll: 0 });
const TARGET_ID = 'postB';
const SHAPE_FORMAT = 'brickkit-shape-evidence-candidates/1';
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = Object.freeze({
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
});
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const round6 = (v) => Math.round(v * 1e6) / 1e6;

const VIEWS8 = Object.freeze([
  { id: 'front', az: 0, el: 0 }, { id: 'right', az: 90, el: 0 },
  { id: 'back', az: 180, el: 0 }, { id: 'left', az: 270, el: 0 },
  { id: 'front-up', az: 0, el: 35 }, { id: 'right-up', az: 90, el: 35 },
  { id: 'back-up', az: 180, el: 35 }, { id: 'left-up', az: 270, el: 35 },
]);
// Extra synthetic independent directions added to the same fixture after the
// "before" CLI run (fixed a-priori directions, not answers; CLI still gets only
// the enlarged photo set).  The CLI-suggestion-driven path is checked separately
// by tools/bench-retake-review.mjs full (summary-v2.md).
const EXTRA_VIEWS = Object.freeze([{ az: 45, el: 0 }, { az: 225, el: 0 }, { az: 135, el: 0 }]);

/* ───────────────────────────── fixture generation ───────────────────────────── */

function buildModel(parts) {
  const b = createBuilder({ catalog, meta: { name: 'phase44-retake', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 });
  b.add('3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 });
  b.add(parts.a, 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
  b.add(parts.b, 4, { id: 'postB', on: 'deck', stud: 24, step: 2 });
  return b.model();
}

function truthFromBaseline(baseline, truthPart) {
  const truth = structuredClone(baseline);
  for (const p of truth.parts) if (isRecord(p) && p.id === TARGET_ID) p.part = truthPart;
  recompute(truth, catalog);
  return truth;
}

function ownerColor(id) {
  const palette = [[198, 62, 58], [58, 126, 194], [54, 153, 102], [221, 154, 48], [142, 98, 190], [48, 164, 172]];
  const text = typeof id === 'string' ? id : '';
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return palette[h % palette.length];
}

async function renderView(baseline, truth, view) {
  const w = SIZE;
  const h = SIZE;
  const bf = createBaselineProjectionFrame(baseline, catalog, { az: view.az, el: view.el, w, h, pad: REGISTER_PAD });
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
      sxF += ux; syF += uy;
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
  return { photo, mask: maskPng, w, h };
}

const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');

function fileDigest(dir) {
  const rows = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => byString(a.name, b.name))) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      if (entry.isDirectory()) { rows.push(`${rel}/`); walk(full); } else rows.push(`${rel}@${sha256Hex(fs.readFileSync(full))}`);
    }
  };
  walk(dir);
  return sha256Hex(Buffer.from(rows.sort(byString).join('\n'), 'utf8'));
}

async function createFixture(root, basePart, truthPart, views) {
  const baseline = buildModel({ a: '3004', b: basePart });
  const truth = truthFromBaseline(baseline, truthPart);
  const truthCheck = validate(truth, catalog, STRICT_OPTS);
  const baseCheck = validate(baseline, catalog, STRICT_OPTS);
  if (!truthCheck.ok || !baseCheck.ok) {
    throw new Error(`fixture ${basePart}->${truthPart} invalid: ${JSON.stringify([truthCheck.errors, baseCheck.errors])}`);
  }
  const photosDir = path.join(root, 'photos');
  const masksDir = path.join(root, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];
  for (const view of views) {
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
      },
    });
  }
  const modelFile = path.join(root, 'model.brick.json');
  const photosFile = path.join(root, 'photos.json');
  writeJson(modelFile, baseline);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    root, baseline, truth, truthPart, modelFile, photosFile, photosDir, masksDir, manifest,
    modelSha: sha256Hex(fs.readFileSync(modelFile)),
  };
}

async function appendTruthView(fix, view, tag) {
  const rendered = await renderView(fix.baseline, fix.truth, view);
  const file = `retake-${tag}.png`;
  fs.writeFileSync(path.join(fix.photosDir, file), rendered.photo);
  fs.writeFileSync(path.join(fix.masksDir, file), rendered.mask);
  const photoSha = sha256Hex(rendered.photo);
  const row = {
    id: `retake_${tag}`, file, kind: 'exterior', azimuth: view.az, elevation: view.el,
    width: rendered.w, height: rendered.h, sha256: photoSha,
    foregroundMask: {
      file: path.join(fix.masksDir, file), photoSha256: photoSha, sha256: sha256Hex(rendered.mask),
      method: SYNTHETIC_METHOD, reviewed: true,
    },
  };
  const photoSet = JSON.parse(fs.readFileSync(fix.photosFile, 'utf8'));
  photoSet.photos = [...photoSet.photos, row];
  writeJson(fix.photosFile, photoSet);
  fix.manifest = photoSet.photos;
  return row;
}

/* ───────────────────────────── CLI & contexts ───────────────────────────────── */

function cliFlags(fix, maxTrials = MAX_TRIALS, maxRetakes = MAX_RETAKES) {
  return [
    'review-part-hypotheses', fix.modelFile,
    '--photos', fix.photosFile, '--dir', fix.photosDir, '--mask-dir', fix.masksDir,
    '--disambiguate', '--max-trials', String(maxTrials), '--max-retakes', String(maxRetakes),
    '--auto-targets', '--adaptive',
  ];
}

function runAutoCli(fix, { maxTrials = MAX_TRIALS, maxRetakes = MAX_RETAKES } = {}) {
  const flags = cliFlags(fix, maxTrials, maxRetakes);
  const before = fileDigest(fix.root);
  const res = spawnSync(process.execPath, [CLI, ...flags], {
    cwd: ROOT, encoding: 'utf8', timeout: 300000, maxBuffer: 128 * 1024 * 1024, windowsHide: true,
  });
  const after = fileDigest(fix.root);
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  if (res.status !== 0 || !isRecord(json) || json.ok !== true) {
    throw new Error(`CLI failed status=${res.status} stderr=${(res.stderr || '').slice(0, 400)} stdout=${(res.stdout || '').slice(0, 400)}`);
  }
  return { flags, json, status: res.status, inputUnchanged: before === after };
}

async function loadContexts(fix) {
  const photoSet = JSON.parse(fs.readFileSync(fix.photosFile, 'utf8'));
  const sink = { errors: [], warnings: [], seen: new Set(), stats: { repeatedIssues: 0, stages: {}, skipped: {} }, views: [] };
  const fresh = await loadFreshCorrectionContext(fix.baseline, photoSet, catalog, {
    dir: fix.photosDir, maskDir: fix.masksDir, modelSha256: fix.modelSha,
  }, sink);
  if (!fresh || (sink.errors && sink.errors.length)) {
    throw new Error(`loadFreshCorrectionContext failed: ${JSON.stringify(sink.errors)}`);
  }
  return fresh;
}

/* ─────────────────────── independent pose/interface replay ───────────────────── */

function poseKey(part) {
  if (!isRecord(part)) return null;
  return JSON.stringify({
    part: part.part ?? null,
    at: Array.isArray(part.at) ? part.at.map(round6) : null,
    rot: part.rot ?? 0,
    up: part.up ?? '+y',
    snot: part.snot ?? 0,
    snap: isRecord(part.snap) ? {
      on: part.snap.on ?? null, stud: part.snap.stud ?? null, receptor: part.snap.receptor ?? null,
      under: part.snap.under === true, along: part.snap.along ?? null, rot: part.snap.rot ?? null, up: part.snap.up ?? null,
    } : null,
  });
}

function contactKeys(model) {
  const parts = model.parts.filter((p) => isRecord(p) && typeof p.id === 'string');
  const keys = [];
  for (let i = 0; i < parts.length; i += 1) {
    for (let j = i + 1; j < parts.length; j += 1) {
      const a = parts[i];
      const b = parts[j];
      const da = catalog.parts[a.part];
      const db = catalog.parts[b.part];
      if (!isRecord(da) || !isRecord(db)) continue;
      let ca; let cb;
      try { ca = partConnectors(a, da); cb = partConnectors(b, db); } catch { continue; }
      for (const s of ca.studs || []) for (const r of cb.receptors || []) {
        if (connectorPairMatches(s, r)) keys.push(`${a.id}>${b.id}|${s.index}/${r.index}|${s.kind}>${r.kind}`);
      }
      for (const s of cb.studs || []) for (const r of ca.receptors || []) {
        if (connectorPairMatches(s, r)) keys.push(`${b.id}>${a.id}|${s.index}/${r.index}|${s.kind}>${r.kind}`);
      }
    }
  }
  return keys.sort(byString);
}

function multisetDiff(a, b) {
  const counts = new Map();
  for (const x of a) counts.set(x, (counts.get(x) || 0) + 1);
  for (const x of b) counts.set(x, (counts.get(x) || 0) - 1);
  let missing = 0;
  let extra = 0;
  for (const c of counts.values()) {
    if (c > 0) missing += c;
    else extra += -c;
  }
  return { missing, extra };
}

function replayChanges(fix, changes) {
  const model = structuredClone(fix.baseline);
  for (const change of Array.isArray(changes) ? changes : []) {
    if (!isRecord(change) || typeof change.partId !== 'string' || !isRecord(change.after)) {
      return { valid: false, reason: 'malformed-change' };
    }
    const idx = model.parts.findIndex((p) => isRecord(p) && p.id === change.partId);
    if (idx < 0) return { valid: false, reason: 'change-part-missing' };
    model.parts[idx] = structuredClone(change.after);
  }
  try { recompute(model, catalog); } catch { return { valid: false, reason: 'recompute-failed' }; }
  const check = validate(model, catalog, STRICT_OPTS);
  if (!check.ok || (check.errors || []).length) return { valid: false, reason: 'candidate-invalid' };
  for (const change of changes) {
    const replayed = model.parts.find((p) => isRecord(p) && p.id === change.partId) || null;
    if (!replayed || poseKey(replayed) !== poseKey(change.after)) return { valid: false, reason: 'after-not-replayable' };
  }
  const truthById = new Map(fix.truth.parts.filter((p) => isRecord(p) && typeof p.id === 'string').map((p) => [p.id, p]));
  const ids = [...new Set([...truthById.keys(), ...model.parts.filter((p) => isRecord(p) && typeof p.id === 'string').map((p) => p.id)])].sort(byString);
  const poseDiffs = ids.filter((id) => {
    const t = truthById.get(id) || null;
    const c = model.parts.find((p) => isRecord(p) && p.id === id) || null;
    return !t || !c || poseKey(t) !== poseKey(c);
  });
  const contactDiff = multisetDiff(contactKeys(fix.truth), contactKeys(model));
  return {
    valid: true,
    poseDiffIds: poseDiffs,
    contactMissing: contactDiff.missing,
    contactExtra: contactDiff.extra,
    matchesTruth: poseDiffs.length === 0 && contactDiff.missing === 0 && contactDiff.extra === 0,
  };
}

function replayReport(fix, report, truthPart) {
  const rows = Array.isArray(report?.physical?.hypotheses) ? report.physical.hypotheses : [];
  const byId = new Map();
  const invalid = [];
  let partHit = false;
  for (const h of rows) {
    if (!isRecord(h) || typeof h.id !== 'string' || !Array.isArray(h.changes)) continue;
    const targetChange = h.changes.find((c) => isRecord(c) && c.partId === TARGET_ID);
    if (targetChange && isRecord(targetChange.after) && targetChange.after.part === truthPart) partHit = true;
    const result = replayChanges(fix, h.changes);
    if (!result.valid) invalid.push({ id: h.id, reason: result.reason || 'replay-invalid' });
    byId.set(h.id, result);
  }
  return {
    count: rows.length,
    invalid,
    byId,
    matchesTruthIds: [...byId.entries()].filter(([, r]) => r.valid && r.matchesTruth).map(([id]) => id),
    partHit,
  };
}

function reliableSuggestion(report) {
  const ranking = isRecord(report?.ranking) ? report.ranking : {};
  const dis = isRecord(report?.disambiguation) ? report.disambiguation : {};
  const rankingUnique = ranking.decision === 'review-candidate' && typeof ranking.bestId === 'string';
  const disUnique = dis.decision === 'review-candidate' && typeof dis.bestId === 'string';
  return {
    rankingDecision: ranking.decision ?? null,
    rankingBestId: typeof ranking.bestId === 'string' ? ranking.bestId : null,
    disambiguationDecision: dis.decision ?? null,
    disambiguationBestId: typeof dis.bestId === 'string' ? dis.bestId : null,
    rankingUnique,
    disambiguationUnique: disUnique,
    reliableUnique: rankingUnique || disUnique,
  };
}

/* ─────────────────────── synthetic independent-view contexts ─────────────────── */

function sphereDirs(count) {
  const all = [];
  const cosLim = Math.cos((20.5 * Math.PI) / 180);
  for (let el = -75; el <= 75; el += 15) {
    for (let az = 0; az < 360; az += 15) {
      const e = (el * Math.PI) / 180;
      const a = (az * Math.PI) / 180;
      all.push({ az, el, v: [Math.cos(e) * Math.cos(a), Math.sin(e), Math.cos(e) * Math.sin(a)] });
    }
  }
  const out = [];
  for (const d of all) {
    if (out.every((o) => o.v[0] * d.v[0] + o.v[1] * d.v[1] + o.v[2] * d.v[2] < cosLim)) {
      out.push(d);
      if (out.length >= count) break;
    }
  }
  return out.map(({ az, el }) => ({ az, el }));
}

/** Cheapest valid registered contexts from baseline-mask projections (no truth photo). */
function synthBaselineContexts(model, count) {
  const w = SIZE;
  const h = SIZE;
  return sphereDirs(count).map((dir, i) => {
    const frame = createBaselineProjectionFrame(model, catalog, { az: dir.az, el: dir.el, w, h, pad: REGISTER_PAD });
    const raster = projectVisibleOwnersWithFrame(model, catalog, frame, { allowExpand: false });
    const sha = sha256Hex(Buffer.from(`phase44-synthetic-view-${i}-${dir.az}-${dir.el}`));
    const photoId = `synth_${i}`;
    return {
      frame: {
        photoId, kind: 'exterior', sha256: sha, az: dir.az, el: dir.el, roll: 0, rollLocked: false,
        w, h, rgba: new Uint8Array(w * h * 4), mask: Uint8Array.from(raster.mask),
        maskSource: 'external-mask-png', degraded: false,
      },
      registration: {
        photoId, sha256: sha, kind: 'exterior', w, h, status: 'registered', reasons: [],
        pose: { az: dir.az, el: dir.el, roll: 0 }, iou: 1, initialIoU: 1,
        transform: { scale: 1, dx: 0, dy: 0, roll: 0 },
        owners: Int32Array.from(raster.owners), ids: [...raster.ids], diagnostics: {},
      },
    };
  });
}

/* ───────────────────────────── shared fixtures ───────────────────────────────── */

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase44-retake-test-'));
after(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }); });

const state = {};

// 1) slope fixture reused for before / after / truncation CLI + module-level controls
state.slope = await createFixture(path.join(tmpRoot, 'slope'), '3004', '3298', VIEWS8);
state.beforeCli = runAutoCli(state.slope);
for (let i = 0; i < EXTRA_VIEWS.length; i += 1) await appendTruthView(state.slope, EXTRA_VIEWS[i], `r${i + 1}`);
state.afterCli = runAutoCli(state.slope);
state.truncCli = runAutoCli(state.slope, { maxTrials: 4 });
state.slopeFresh = await loadContexts(state.slope);
state.slopeModule = shapeEvidenceCandidates(state.slope.baseline, catalog, state.slopeFresh.contexts, [TARGET_ID], { maxTrials: MAX_TRIALS });

// 2) correct baseline (postB=3004 already truth)
state.correct = await createFixture(path.join(tmpRoot, 'correct-baseline'), '3004', '3004', VIEWS8);
state.correctCli = runAutoCli(state.correct);

// 3) non-original-part generalization with a truncated same-footprint family: 3020 -> 3039
state.gen = await createFixture(path.join(tmpRoot, 'generalization'), '3020', '3039', VIEWS8);
for (let i = 0; i < EXTRA_VIEWS.length; i += 1) await appendTruthView(state.gen, EXTRA_VIEWS[i], `g${i + 1}`);
state.genFresh = await loadContexts(state.gen);
state.genSel = selectReviewTargets(state.gen.baseline, catalog, state.genFresh.contexts, {
  review: state.genFresh.review, modelSha256: state.genFresh.sha || state.gen.modelSha, disambiguate: true,
});
const genSelectedIds = Array.isArray(state.genSel.selectedPartIds) ? [...state.genSel.selectedPartIds] : [];
state.genSelectedIds = genSelectedIds;
state.genModule = shapeEvidenceCandidates(state.gen.baseline, catalog, state.genFresh.contexts, genSelectedIds, { maxTrials: MAX_TRIALS });

// 4) same-footprint positive fixture (plate 3023 -> brick 3004, same 2x1 footprint)
state.plate = await createFixture(path.join(tmpRoot, 'plate'), '3023', '3004', VIEWS8);
state.plateFresh = await loadContexts(state.plate);
state.plateModule = shapeEvidenceCandidates(state.plate.baseline, catalog, state.plateFresh.contexts, [TARGET_ID], { maxTrials: 4 });

/* ───────────────────────────────────── tests ─────────────────────────────────── */

test('44D-1: real auto CLI passes no target/alternative hint; triggered shape evidence is bounded, proved and disclosed', () => {
  for (const [label, run] of [['before', state.beforeCli], ['after', state.afterCli], ['truncated', state.truncCli]]) {
    for (const forbidden of ['--part-id', '--alternatives']) {
      assert.ok(!run.flags.includes(forbidden), `${label}: auto input must not pass ${forbidden}`);
    }
    for (const required of ['--auto-targets', '--adaptive', '--disambiguate', '--max-trials', '--max-retakes']) {
      assert.ok(run.flags.includes(required), `${label}: missing ${required}`);
    }
    assert.equal(run.status, 0, label);
    assert.equal(run.inputUnchanged, true, `${label}: CLI run rewrote fixture bytes`);
    const report = run.json;
    assert.deepEqual(report.errors, [], label);
    assert.equal(report.ok, true, label);
    assert.equal(report.applied, 0, label);
    assert.equal(report.identityAccepted, false, label);
    assert.equal(report.stats.inputs.autoTargets, true, label);
    assert.equal(report.stats.inputs.adaptive, true, label);
    assert.equal(report.stats.inputs.disambiguate, true, label);
    assert.deepEqual(report.stats.inputs.alternatives, {}, `${label}: auto path must not inject alternatives`);
    assert.deepEqual(report.stats.inputs.partIds, report.selection.selectedPartIds, label);
    assert.ok(report.selection.selectedPartIds.includes(TARGET_ID), label);
    assert.equal(report.stats.stages.shapeEvidence.ok, true, label);
    assert.ok(isRecord(report.shapeEvidence), `${label}: triggered run must carry shapeEvidence`);
    assert.equal(report.shapeEvidence.format, SHAPE_FORMAT, label);
    assert.equal(report.shapeEvidence.ok, true, label);
    assert.equal(report.shapeEvidence.identityAccepted, false, label);
    assert.equal(report.shapeEvidence.applied, 0, label);
    const row = report.shapeEvidence.targets[TARGET_ID];
    assert.ok(isRecord(row), label);
    assert.equal(row.basePart, '3004', label);
    assert.deepEqual(row.baseSize, [2, 1], label);
    assert.equal(row.status, 'expanded', label);
    assert.ok(Array.isArray(row.candidates), label);
    assert.equal(row.candidates.length, row.stats.emittedDefs, label);
    assert.ok(row.candidates.length >= 1 && row.candidates.length <= 6, `${label}: bounded emitted candidates`);
    const st = row.stats;
    assert.equal(st.scannedDefs, st.eligibleDefs, `${label}: every eligible def was scanned`);
    assert.ok(st.shortlistedDefs <= 64, label);
    assert.ok(st.omittedNotShortlisted > 0, `${label}: bounded prefilter omission must be disclosed`);
    assert.ok(st.omittedQualifiedNotEmitted + st.omittedNotShortlisted + st.skippedBoxes > 0, label);
    assert.equal(row.truncated, true, `${label}: bounded expansion must never claim completeness`);
    assert.equal(row.trigger.status, 'triggered', label);
    assert.equal(row.trigger.truncated, true, label);
    assert.equal(row.trigger.full, 102, `${label}: real same-footprint catalog family size`);
    assert.equal(row.trigger.covered, label === 'truncated' ? 8 : 48, `${label}: real max-round coverage at budget`);
    assert.equal(row.trigger.maxTrials, label === 'truncated' ? 4 : MAX_TRIALS, label);
    assert.ok(row.trigger.full > row.trigger.covered, label);
    const seen = new Set();
    for (const cand of row.candidates) {
      assert.equal(typeof cand.part, 'string', label);
      assert.ok(catalog.parts[cand.part], `${label}: candidate part must exist in real catalog`);
      assert.ok(!seen.has(cand.part), `${label}: duplicate emitted part`);
      seen.add(cand.part);
      assert.ok(cand.size[0] !== 2 || cand.size[1] !== 1, `${label}: emitted footprint must differ from baseline`);
      assert.ok(cand.supportGroups >= 2, `${label}: requires >=2 independent supporting groups`);
      assert.equal(cand.regressGroups, 0, `${label}: regression veto`);
      assert.equal(cand.supportGroups + cand.regressGroups + cand.neutralGroups, st.groupsUsed, label);
      assert.equal(cand.groups.length, cand.supportGroups + cand.regressGroups, `${label}: compact non-neutral group rows`);
      assert.equal(cand.groups.filter((g) => g.verdict === 'support').length, cand.supportGroups, label);
      assert.equal(cand.groups.filter((g) => g.verdict === 'regression').length, cand.regressGroups, label);
      assert.ok(cand.reasons.includes('multi-direction-shape-evidence'), label);
      assert.ok(Number.isInteger(cand.totalNetPixels), label);
    }
    const text = JSON.stringify(report);
    assert.ok(!text.includes(tmpRoot), `${label}: report must not leak temp root`);
    assert.ok(!text.includes(os.tmpdir()), `${label}: report must not leak tmpdir`);
    assert.ok(!text.includes('Uint8Array'), `${label}: report must not contain raw buffers`);
  }
  const stage = state.afterCli.json.stats.stages.shapeEvidence;
  assert.equal(stage.targets[0].status, 'expanded');
  assert.equal(stage.truncated, true);
  assert.equal(stage.groupsOver32, false);
});

test('44D-2: retake changes real candidates; full pose/interface replay; candidate hit and unique recommendation reported separately', () => {
  const before = state.beforeCli.json;
  const after = state.afterCli.json;
  const beforeEmitted = before.shapeEvidence.targets[TARGET_ID].candidates.map((c) => c.part);
  const afterEmitted = after.shapeEvidence.targets[TARGET_ID].candidates.map((c) => c.part);
  assert.ok(!beforeEmitted.includes('3298'), `before retake 3298 must be absent, got ${beforeEmitted.join(',')}`);
  assert.ok(afterEmitted.includes('3298'), `after retake 3298 must be present, got ${afterEmitted.join(',')}`);
  assert.ok(!sameJson(beforeEmitted, afterEmitted), 'retake must change the evidence candidate proposal');
  assert.ok(after.shapeEvidence.targets[TARGET_ID].stats.usableViews > before.shapeEvidence.targets[TARGET_ID].stats.usableViews);
  assert.ok(after.shapeEvidence.targets[TARGET_ID].stats.independentViewGroups
    > before.shapeEvidence.targets[TARGET_ID].stats.independentViewGroups);
  assert.equal(after.shapeEvidence.targets[TARGET_ID].stats.duplicateShaViews, 0);

  const beforeReplay = replayReport(state.slope, before, '3298');
  const afterReplay = replayReport(state.slope, after, '3298');
  assert.deepEqual(beforeReplay.invalid, [], 'every before hypothesis must independently replay');
  assert.deepEqual(afterReplay.invalid, [], 'every after hypothesis must independently replay');
  assert.ok(beforeReplay.count > 0 && afterReplay.count > 0);
  assert.equal(beforeReplay.partHit, false);
  assert.equal(afterReplay.partHit, true);
  assert.equal(beforeReplay.matchesTruthIds.length, 0);
  assert.ok(afterReplay.matchesTruthIds.length >= 1, 'after retake must contain a truth-matching whole-pose/interface candidate');
  const truthMatch = afterReplay.byId.get(afterReplay.matchesTruthIds[0]);
  assert.equal(truthMatch.poseDiffIds.length, 0);
  assert.equal(truthMatch.contactMissing, 0);
  assert.equal(truthMatch.contactExtra, 0);

  const beforeUnique = reliableSuggestion(before);
  const afterUnique = reliableSuggestion(after);
  if (afterUnique.rankingUnique) {
    const hit = afterReplay.byId.get(afterUnique.rankingBestId);
    assert.ok(hit && hit.matchesTruth, 'ranking review-candidate must not recommend a non-truth candidate');
  }
  if (afterUnique.disambiguationUnique) {
    const hit = afterReplay.byId.get(afterUnique.disambiguationBestId);
    assert.ok(hit && hit.matchesTruth, 'disambiguation review-candidate must not recommend a non-truth candidate');
  }
  if (!afterUnique.rankingUnique) assert.equal(afterUnique.rankingBestId, null);
  if (!afterUnique.disambiguationUnique) assert.equal(afterUnique.disambiguationBestId, null);
  const diagnostics = {
    beforeEmitted, afterEmitted,
    afterIndependentViewGroups: after.shapeEvidence.targets[TARGET_ID].stats.independentViewGroups,
    candidateHitPartNumber: afterReplay.partHit,
    candidateHitExactPoseAndInterfaces: afterReplay.matchesTruthIds.length > 0,
    afterRankingDecision: afterUnique.rankingDecision,
    afterRankingBestId: afterUnique.rankingBestId,
    afterDisambiguationDecision: afterUnique.disambiguationDecision,
    afterDisambiguationBestId: afterUnique.disambiguationBestId,
    reliableUniqueRecommendation: afterUnique.reliableUnique,
    beforeReliableUnique: beforeUnique.reliableUnique,
  };
  assert.equal(diagnostics.candidateHitPartNumber, true);
  assert.equal(diagnostics.candidateHitExactPoseAndInterfaces, true);
  assert.equal(typeof diagnostics.reliableUniqueRecommendation, 'boolean');
  if (diagnostics.reliableUniqueRecommendation) {
    assert.ok(diagnostics.afterDisambiguationBestId !== null || diagnostics.afterRankingBestId !== null);
  } else {
    assert.equal(diagnostics.afterDisambiguationBestId, null);
    assert.equal(diagnostics.afterRankingBestId, null);
  }
  console.log('[phase44-retake-v2] actual outcomes:', JSON.stringify(diagnostics));
});

test('44D-3: generalization with non-original parts (3020 -> 3039) uses real auto selection and hits the truth candidate', () => {
  assert.equal(state.genSel.ok, true, JSON.stringify(state.genSel.errors || []));
  assert.deepEqual(state.genSelectedIds, [TARGET_ID], 'real auto target selection must pick postB');
  assert.equal(state.genModule.ok, true, JSON.stringify(state.genModule.errors || []));
  const row = state.genModule.targets[TARGET_ID];
  assert.equal(row.status, 'expanded');
  assert.equal(row.trigger.status, 'triggered');
  assert.equal(row.trigger.full, 76);
  assert.equal(row.trigger.covered, 48);
  assert.ok(row.truncated);
  const emitted = row.candidates.map((c) => c.part);
  assert.ok(emitted.includes('3039'), `truth part 3039 must be proposed, got ${emitted.join(',')}`);
  assert.ok(!emitted.includes('3298'), 'proposal must not be hardcoded to the original fixture truth');
  for (const cand of row.candidates) {
    assert.ok(cand.size[0] !== 4 || cand.size[1] !== 2, 'candidate footprint must differ from baseline [4,2]');
    assert.ok(cand.supportGroups >= 2 && cand.regressGroups === 0);
  }
  const baselineTarget = state.gen.baseline.parts.find((p) => p.id === TARGET_ID);
  const replayed = replayChanges(state.gen, [{ partId: TARGET_ID, after: { ...baselineTarget, part: '3039' } }]);
  assert.equal(replayed.valid, true);
  assert.equal(replayed.matchesTruth, true);
  assert.equal(row.stats.emittedDefs, row.candidates.length);
});

test('44D-4: correct-baseline control refuses to select a target and never invokes shape expansion', () => {
  assert.equal(state.correctCli.inputUnchanged, true);
  const report = state.correctCli.json;
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.selection.selectedPartIds, []);
  assert.equal(report.selection.suspects.length, 0);
  assert.ok(report.selection.reasons.includes('fine-baseline-explains-all-views'), JSON.stringify(report.selection.reasons));
  assert.equal(Object.hasOwn(report, 'shapeEvidence'), false, 'control path must not add shapeEvidence');
  assert.equal(report.stats.stages.shapeEvidence, undefined, 'control path must not run shape expansion');
  assert.equal(report.physical.hypotheses.length, 0);
  assert.equal(report.physical.stats.evaluated, 0);
  assert.equal(report.physical.stats.truncated, false);
  assert.equal(report.ranking.decision, 'insufficient');
  assert.equal(report.ranking.bestId, null);
  assert.equal(report.disambiguation.decision, 'insufficient');
  assert.equal(report.disambiguation.bestId, null);
  assert.equal(report.applied, 0);
  assert.equal(report.identityAccepted, false);
});

test('44D-5: duplicate-SHA / same-direction frames do not double weight; insufficient views abstain; deterministic & fail-closed', () => {
  const fresh = state.slopeFresh;
  assert.ok(fresh.contexts.length >= 11);
  const base = state.slopeModule;
  assert.equal(base.ok, true);
  assert.equal(base.format, SHAPE_FORMAT);
  assert.equal(base.identityAccepted, false);
  assert.equal(base.applied, 0);
  const baseRow = base.targets[TARGET_ID];
  assert.equal(baseRow.status, 'expanded');
  assert.ok(baseRow.candidates.some((c) => c.part === '3298'));
  const candidateSnapshot = (out) => out.targets[TARGET_ID].candidates.map((c) => ({
    part: c.part, supportGroups: c.supportGroups, regressGroups: c.regressGroups,
    neutralGroups: c.neutralGroups, totalNetPixels: c.totalNetPixels,
    totalGainedPixels: c.totalGainedPixels, totalLostPixels: c.totalLostPixels,
  }));
  const baseSnap = candidateSnapshot(base);

  // (a) same SHA + same direction duplicate -> same independent group, no extra weight
  const src = fresh.contexts[0];
  const dupCtx = {
    frame: { ...src.frame, photoId: 'dup-same-sha' },
    registration: { ...src.registration, photoId: 'dup-same-sha' },
  };
  const dupOut = shapeEvidenceCandidates(state.slope.baseline, catalog, [...fresh.contexts, dupCtx], [TARGET_ID], { maxTrials: 24 });
  assert.equal(dupOut.ok, true);
  assert.equal(dupOut.targets[TARGET_ID].stats.independentViewGroups, baseRow.stats.independentViewGroups);
  assert.ok(dupOut.targets[TARGET_ID].stats.duplicateShaViews > baseRow.stats.duplicateShaViews);
  assert.deepEqual(candidateSnapshot(dupOut), baseSnap, 'duplicate SHA must not inflate candidates/support');
  assert.equal(dupOut.targets[TARGET_ID].stats.groupsUsed, baseRow.stats.groupsUsed);

  // (b) same declared direction, different SHA -> same direction group, no extra weight
  const variantSha = sha256Hex(Buffer.from('phase44-same-direction-variant'));
  const variantCtx = {
    frame: { ...src.frame, photoId: 'same-dir-diff-sha', sha256: variantSha },
    registration: { ...src.registration, photoId: 'same-dir-diff-sha', sha256: variantSha },
  };
  const variantOut = shapeEvidenceCandidates(state.slope.baseline, catalog, [...fresh.contexts, variantCtx], [TARGET_ID], { maxTrials: 24 });
  assert.equal(variantOut.ok, true);
  assert.equal(variantOut.targets[TARGET_ID].stats.independentViewGroups, baseRow.stats.independentViewGroups);
  assert.equal(variantOut.targets[TARGET_ID].stats.duplicateShaViews, baseRow.stats.duplicateShaViews);
  assert.deepEqual(candidateSnapshot(variantOut), baseSnap, 'same-direction data must not add support/candidates');

  // (c) only one independent direction -> conservative abstention, no candidates
  const single = shapeEvidenceCandidates(state.slope.baseline, catalog, [src], [TARGET_ID], { maxTrials: 24 });
  assert.equal(single.ok, true);
  const singleRow = single.targets[TARGET_ID];
  assert.equal(singleRow.status, 'insufficient-independent-views');
  assert.deepEqual(singleRow.candidates, []);
  assert.ok(singleRow.reasons.includes('insufficient-independent-views'));
  assert.equal(singleRow.stats.independentViewGroups, 1);
  assert.equal(singleRow.stats.emittedDefs, 0);

  // (d) deterministic on identical inputs, inputs untouched, bad inputs fail closed
  const baselineSnapshot = JSON.stringify(state.slope.baseline);
  const contextSnapshot = fresh.contexts.map((c) => c.frame.photoId).join(',');
  const again = shapeEvidenceCandidates(state.slope.baseline, catalog, fresh.contexts, [TARGET_ID], { maxTrials: 24 });
  assert.deepEqual(again, base, 'module output must be deterministic');
  assert.equal(JSON.stringify(state.slope.baseline), baselineSnapshot, 'module must not mutate baseline model');
  assert.equal(fresh.contexts.map((c) => c.frame.photoId).join(','), contextSnapshot, 'module must not mutate contexts');

  const bad = shapeEvidenceCandidates(null, catalog, fresh.contexts, [TARGET_ID], { maxTrials: 24 });
  assert.equal(bad.ok, false);
  assert.ok(Array.isArray(bad.errors) && bad.errors.length > 0);
  assert.equal(bad.identityAccepted, false);
  assert.equal(bad.applied, 0);
  const badTargets = shapeEvidenceCandidates(state.slope.baseline, catalog, fresh.contexts, [], { maxTrials: 24 });
  assert.equal(badTargets.ok, false);
  const badOpts = shapeEvidenceCandidates(state.slope.baseline, catalog, fresh.contexts, [TARGET_ID], { maxTrials: 'x' });
  assert.equal(badOpts.ok, false);
});

test('44D-6: tight maxTrials=4 truncation keeps the evidence proposal but abstains from any unique recommendation', () => {
  assert.equal(state.truncCli.inputUnchanged, true);
  const report = state.truncCli.json;
  assert.equal(report.ok, true);
  assert.ok(report.selection.selectedPartIds.includes(TARGET_ID));
  const row = report.shapeEvidence.targets[TARGET_ID];
  assert.ok(row.candidates.some((c) => c.part === '3298'), 'truncation must not drop the evidence proposal before the solver');
  assert.equal(row.trigger.maxTrials, 4);
  assert.equal(row.trigger.covered, 8);
  assert.equal(row.trigger.full, 102);
  assert.ok(report.physical.stats.evaluated <= 4, `budget=4 was exceeded: ${report.physical.stats.evaluated}`);
  assert.equal(report.physical.stats.truncated, true);
  assert.ok(report.physical.stats.adaptive.nonExhaustiveReasons.includes('trial-budget-exhausted'));
  assert.ok(report.physical.stats.adaptive.nonExhaustiveReasons.includes('shape-evidence-expansion-bounded'));
  assert.equal(report.physical.stats.adaptive.exhaustive, false);
  assert.notEqual(report.ranking.decision, 'review-candidate');
  assert.equal(report.ranking.bestId, null);
  assert.notEqual(report.disambiguation.decision, 'review-candidate');
  assert.equal(report.disambiguation.bestId, null);
  assert.equal(report.applied, 0);
  assert.equal(report.identityAccepted, false);
  const summary = report.physical.stats.shapeEvidence;
  assert.equal(summary.truncated, true);
  assert.ok(summary.omitted > 0);
  assert.equal(summary.targets[0].maxTrials, 4);
  assert.equal(summary.targets[0].sameFootprintFull, 102);
  assert.equal(summary.targets[0].sameFootprintCovered, 8);
});

test('44D-7: trigger proof uses real catalog/adaptiveRounds: exhaustible 1x3 & 2x6 families do not scan; special ids & bad data stay safe', () => {
  const modelFor = (part) => {
    const clone = structuredClone(state.slope.baseline);
    clone.parts.find((p) => p.id === TARGET_ID).part = part;
    return clone;
  };
  const exhaustion = [
    ['4286', 19], ['4595', 13], ['44126', 6], ['3034', 10],
  ];
  for (const [part, full] of exhaustion) {
    const proof = sameFootprintDomainState(catalog, { id: TARGET_ID, part }, catalog.parts[part], 24);
    assert.equal(proof.ok, true, part);
    assert.equal(proof.truncated, false, part);
    assert.equal(proof.full, full, part);
    assert.equal(proof.covered, full, part);
    assert.equal(proof.round, 'expanded', part);
    const need = shapeEvidenceNeeded(modelFor(part), catalog, [TARGET_ID], 24);
    assert.equal(need.ok, true, part);
    assert.equal(need.needed, false, part);
    assert.equal(need.targets[0].status, 'same-footprint-domain-exhaustive', part);
    const out = shapeEvidenceCandidates(modelFor(part), catalog, [], [TARGET_ID], { maxTrials: 24 });
    assert.equal(out.ok, true, part);
    const row = out.targets[TARGET_ID];
    assert.equal(row.status, 'same-footprint-domain-exhaustive', part);
    assert.deepEqual(row.candidates, [], part);
    assert.equal(row.trigger.truncated, false, part);
    assert.equal(row.stats.scannedDefs, 0, `${part}: exhaustible family must not start cross-footprint scan`);
    assert.equal(row.stats.shortlistedDefs, 0, part);
    assert.equal(row.stats.emittedDefs, 0, part);
  }
  // 2x1 / 4x2 common families are provably truncated under the real default budget
  for (const [part, full, covered] of [['3004', 102, 48], ['3003', 172, 48], ['3020', 76, 48]]) {
    const proof = sameFootprintDomainState(catalog, { id: TARGET_ID, part }, catalog.parts[part], 24);
    assert.equal(proof.ok, true, part);
    assert.equal(proof.truncated, true, part);
    assert.equal(proof.full, full, part);
    assert.equal(proof.covered, covered, part);
    assert.equal(proof.omitted, full - covered, part);
    assert.equal(proof.maxTrials, 24, part);
  }
  const needTrunc = shapeEvidenceNeeded(modelFor('3004'), catalog, [TARGET_ID], 24);
  assert.equal(needTrunc.ok, true);
  assert.equal(needTrunc.needed, true);
  assert.equal(needTrunc.targets[0].status, 'triggered');
  // budget variants use the solver's real budget, never an inflated one
  const p4 = sameFootprintDomainState(catalog, { id: TARGET_ID, part: '3004' }, catalog.parts['3004'], 4);
  assert.equal(p4.truncated, true);
  assert.equal(p4.full, 102);
  assert.equal(p4.covered, 8);
  assert.equal(p4.round, 'families');
  const p0 = sameFootprintDomainState(catalog, { id: TARGET_ID, part: '3004' }, catalog.parts['3004'], 0);
  assert.equal(p0.ok, true);
  assert.equal(p0.truncated, false);
  assert.equal(p0.reason, 'zero-budget');

  // special instance ids must not alter the truncation conclusion
  const special = structuredClone(state.slope.baseline);
  const specialTarget = special.parts.find((p) => p.id === TARGET_ID);
  specialTarget.id = '__proto__';
  const specialNeed = shapeEvidenceNeeded(special, catalog, ['__proto__'], 24);
  assert.equal(specialNeed.ok, true);
  assert.equal(specialNeed.needed, true);
  assert.equal(specialNeed.targets[0].status, 'triggered');
  assert.equal(specialNeed.targets[0].full, 102);
  assert.equal(specialNeed.targets[0].covered, 48);
  const specialProof = sameFootprintDomainState(catalog, { id: '__proto__', part: '3004' }, catalog.parts['3004'], 24);
  assert.equal(specialProof.truncated, true);
  assert.equal(specialProof.full, 102);
  // malformed data: no throw, no trigger, no false completeness
  assert.equal(shapeEvidenceNeeded(null, catalog, [TARGET_ID], 24).ok, false);
  assert.equal(shapeEvidenceNeeded(modelFor('3004'), {}, [TARGET_ID], 24).ok, false);
  assert.equal(shapeEvidenceNeeded(modelFor('3004'), catalog, ['missing'], 24).ok, true);
  assert.equal(shapeEvidenceNeeded(modelFor('3004'), catalog, ['missing'], 24).needed, false);
  assert.equal(sameFootprintDomainState(null, { part: '3004' }, {}, 24).ok, false);
  assert.equal(sameFootprintDomainState(catalog, { part: '3004' }, catalog.parts['3004'], 'bad').ok, false);
});

test('44D-8: first round keeps original same-footprint coverage; only internal raw evidence reaches the solver; non-adaptive/explicit/zero budget stay clean', () => {
  // (a) first-round coverage on a same-footprint positive fixture (baseline 3023 -> truth 3004)
  const opts4 = { partIds: [TARGET_ID], adaptive: true, maxTrials: 4, review: state.plateFresh.review };
  const noEv = solvePartHypotheses(state.plate.baseline, catalog, opts4);
  const withEv = solvePartHypotheses(state.plate.baseline, catalog, { ...opts4, shapeEvidence: state.plateModule });
  assert.equal(noEv.ok, true);
  assert.equal(withEv.ok, true);
  assert.equal(state.plateModule.targets[TARGET_ID].status, 'expanded');
  assert.equal(state.plateModule.targets[TARGET_ID].trigger.maxTrials, 4);
  assert.deepEqual(withEv.stats.adaptive.rounds[0], noEv.stats.adaptive.rounds[0],
    'first round must be identical: original same-footprint coverage retained before any shape-evidence design');
  assert.ok(noEv.hypotheses.length > 0 && withEv.hypotheses.length > 0);
  const partOf = (h) => h.changes?.[0]?.after?.part ?? null;
  assert.equal(partOf(noEv.hypotheses[0]), '3004');
  assert.equal(partOf(withEv.hypotheses[0]), '3004', 'rank-first same-footprint truth candidate retained first');
  const truthHyp = withEv.hypotheses.find((h) => partOf(h) === '3004');
  assert.ok(truthHyp);
  assert.equal(replayChanges(state.plate, truthHyp.changes).matchesTruth, true);
  assert.equal(Object.hasOwn(noEv.stats, 'shapeEvidence'), false);
  // With 44E exact framing on `back-up`, spurious wrong part `44675` is eliminated while truth `3039` remains emitted.
  assert.ok(state.plateModule.targets[TARGET_ID].candidates.some((c) => c.part === '3039'));
  assert.equal(withEv.stats.shapeEvidence.targets[0].emitted, state.plateModule.targets[TARGET_ID].candidates.length);
  assert.equal(withEv.stats.shapeEvidence.targets[0].sameFootprintFull, 102);
  assert.equal(withEv.stats.shapeEvidence.targets[0].sameFootprintCovered, 8);

  // (b) display/serialized copies, malformed values, or wrong-budget proof never reach the solver
  const opts2 = { partIds: [TARGET_ID], adaptive: true, maxTrials: 2, review: state.plateFresh.review };
  const noEv2 = solvePartHypotheses(state.plate.baseline, catalog, opts2);
  const displayCopy = JSON.parse(JSON.stringify(state.plateModule));
  const badEvidenceVariants = [
    null, [], {},
    { ok: true, format: SHAPE_FORMAT, targets: {}, errors: [], warnings: [], limitations: [], identityAccepted: false, applied: 0 },
    displayCopy,
    { ...displayCopy, format: 'wrong-format' },
    /* raw module result proved for maxTrials=4 used with a maxTrials=2 solver -> wrong budget */ state.plateModule,
  ];
  for (const variant of badEvidenceVariants) {
    const got = solvePartHypotheses(state.plate.baseline, catalog, { ...opts2, shapeEvidence: variant });
    assert.deepEqual(got, noEv2, 'non-internal / malformed / wrong-budget shapeEvidence must be ignored completely');
    assert.equal(Object.hasOwn(got.stats, 'shapeEvidence'), false);
  }

  // (c) non-adaptive and explicit alternatives paths never use or pollute evidence
  const nonAdOpts = { partIds: [TARGET_ID], adaptive: false, maxTrials: 2, review: state.plateFresh.review };
  const nonAdNo = solvePartHypotheses(state.plate.baseline, catalog, nonAdOpts);
  const nonAdEv = solvePartHypotheses(state.plate.baseline, catalog, { ...nonAdOpts, shapeEvidence: state.plateModule });
  assert.deepEqual(nonAdEv, nonAdNo, 'non-adaptive path must ignore shapeEvidence');
  const explicitOpts = {
    partIds: [TARGET_ID], adaptive: true, maxTrials: 2, review: state.plateFresh.review,
    alternatives: { [TARGET_ID]: ['3004'] },
  };
  const explicitNo = solvePartHypotheses(state.plate.baseline, catalog, explicitOpts);
  const explicitEv = solvePartHypotheses(state.plate.baseline, catalog, { ...explicitOpts, shapeEvidence: state.plateModule });
  assert.deepEqual(explicitEv, explicitNo, 'explicit alternatives domain must ignore shapeEvidence and stay clean');

  // (d) zero budget adaptive path stays clean too
  const zeroOpts = { partIds: [TARGET_ID], adaptive: true, maxTrials: 0, review: state.plateFresh.review };
  const zeroNo = solvePartHypotheses(state.plate.baseline, catalog, zeroOpts);
  const zeroEv = solvePartHypotheses(state.plate.baseline, catalog, { ...zeroOpts, shapeEvidence: state.plateModule });
  assert.deepEqual(zeroEv, zeroNo, 'zero budget must ignore shapeEvidence and keep stats unpolluted');
  assert.equal(Object.hasOwn(zeroEv.stats, 'shapeEvidence'), false);
});

test('44D-9: >32 independent groups are all evaluated (never sliced) and explicitly disclosed', () => {
  const contexts = synthBaselineContexts(state.slope.baseline, 33);
  assert.equal(contexts.length, 33);
  const out = shapeEvidenceCandidates(state.slope.baseline, catalog, contexts, [TARGET_ID], { maxTrials: 24 });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.stats.independentViewGroups, 33);
  assert.equal(out.stats.groupsUsed, 33);
  assert.equal(out.stats.groupsOver32, true);
  assert.ok(out.warnings.some((w) => w.code === 'shape-evidence-many-independent-groups'), JSON.stringify(out.warnings));
  const row = out.targets[TARGET_ID];
  assert.ok(row);
  assert.equal(row.stats.independentViewGroups, 33);
  assert.equal(row.stats.groupsUsed, 33);
  assert.equal(row.stats.groupsOver32, true);
  assert.ok(row.reasons.includes('independent-view-groups-over-32'), JSON.stringify(row.reasons));
  assert.equal(row.status, 'no-shape-supported-candidates');
  assert.equal(row.stats.scannedDefs, row.stats.eligibleDefs);
  assert.equal(row.candidates.length, 0);
});

test('44D-10: disambiguated target promotion generalizes across renamed ids and rejects locks, missing DAT, and single-view noise', async () => {
  // 1) Positive generalization: completely renamed instance IDs & different colors still select `slopeTarget` over indirect-only `guardS`.
  const bRenamed = createBuilder({ catalog, meta: { name: 'renamed-slope', front: '+z' } });
  bRenamed.add('3035', 15, { id: 'baseDeck', at: [0, 0, 0], step: 1 });
  bRenamed.add('3003', 14, { id: 'guardW', on: 'baseDeck', stud: 0, step: 2 });
  bRenamed.add('3003', 14, { id: 'guardS', on: 'baseDeck', stud: 2, step: 2 });
  bRenamed.add('3004', 2, { id: 'pillarMid', on: 'baseDeck', stud: 12, step: 2 });
  bRenamed.add('3004', 2, { id: 'slopeTarget', on: 'baseDeck', stud: 24, step: 2 });
  const renamedBase = bRenamed.model();
  const renamedTruth = structuredClone(renamedBase);
  renamedTruth.parts.find((p) => p.id === 'slopeTarget').part = '3298';
  recompute(renamedTruth, catalog);
  const renamedDir = path.join(tmpRoot, 'renamed-gen');
  const pDir = path.join(renamedDir, 'photos');
  const mDir = path.join(renamedDir, 'masks');
  fs.mkdirSync(pDir, { recursive: true });
  fs.mkdirSync(mDir, { recursive: true });
  const renamedManifest = [];
  for (const view of VIEWS8) {
    const rendered = await renderView(renamedBase, renamedTruth, view);
    const file = `${view.id}.png`;
    fs.writeFileSync(path.join(pDir, file), rendered.photo);
    fs.writeFileSync(path.join(mDir, file), rendered.mask);
    const photoSha = sha256Hex(rendered.photo);
    renamedManifest.push({
      id: view.id, file, kind: 'exterior', azimuth: view.az, elevation: view.el,
      width: rendered.w, height: rendered.h, sha256: photoSha,
      foregroundMask: {
        file: path.join(mDir, file), photoSha256: photoSha, sha256: sha256Hex(rendered.mask),
        method: SYNTHETIC_METHOD, reviewed: true,
      },
    });
  }
  const renamedFix = {
    baseline: renamedBase, truth: renamedTruth,
    modelFile: path.join(renamedDir, 'model.brick.json'),
    photosFile: path.join(renamedDir, 'photos.json'),
    photosDir: pDir, masksDir: mDir,
  };
  writeJson(renamedFix.modelFile, renamedBase);
  writeJson(renamedFix.photosFile, { format: 'brickbuild-photos', version: '0.2', photos: renamedManifest });
  renamedFix.modelSha = sha256Hex(fs.readFileSync(renamedFix.modelFile));
  const renamedFresh = await loadContexts(renamedFix);

  const genSel = selectReviewTargets(renamedBase, catalog, renamedFresh.contexts, {
    review: renamedFresh.review, modelSha256: renamedFix.modelSha, disambiguate: true,
  });
  assert.equal(genSel.ok, true, JSON.stringify(genSel.errors));
  assert.deepEqual(genSel.selectedPartIds, ['slopeTarget'], 'must promote dual-direct broader suspect regardless of instance IDs');
  assert.equal(genSel.suspects[0].partId, 'slopeTarget');

  // 2) Negative/safety control — locking `slopeTarget` still blocks it and selects next legal suspect (never bypasses lock).
  const lockedSlope = structuredClone(renamedBase);
  lockedSlope.parts.find((p) => p.id === 'slopeTarget').locked = true;
  const lockedSel = selectReviewTargets(lockedSlope, catalog, renamedFresh.contexts, {
    review: renamedFresh.review, disambiguate: true,
  });
  assert.equal(lockedSel.ok, true, JSON.stringify(lockedSel.errors));
  assert.ok(!lockedSel.selectedPartIds.includes('slopeTarget'), 'locked candidate must remain unselectable');
  assert.ok(lockedSel.blocked.some((b) => b.code === 'target-locked' && b.partId === 'slopeTarget'));

  // 3) Negative control — missing DAT (`resolve: () => null`) keeps conservative baseline order without unverified direct promotion.
  const noDatSel = selectReviewTargets(renamedBase, catalog, renamedFresh.contexts, {
    review: renamedFresh.review, modelSha256: renamedFix.modelSha, disambiguate: true, resolve: () => null,
  });
  assert.equal(noDatSel.ok, true, JSON.stringify(noDatSel.errors));
  assert.deepEqual(noDatSel.selectedPartIds, ['guardS'], 'missing fine DAT verification must fall back conservatively');

  // 4) Negative control — single-view `model-foreground-extra` noise (< minIndependentViews) on a broader-view distractor
  //    must NOT hijack a higher-scoring indirect suspect (`railS` 3 views vs `postA`/`postB` each with only 1 non-artifact direct view).
  const noiseBase = state.slope.baseline;
  const noiseContexts = state.slopeFresh.contexts
    .filter((c) => ['front', 'back', 'right', 'left', 'front-up'].includes(c.frame.photoId))
    .map((c) => ({ frame: { ...c.frame, mask: Uint8Array.from(c.frame.mask) }, registration: c.registration }));
  const frontUpCtx = noiseContexts.find((c) => c.frame.photoId === 'front-up');
  assert.ok(frontUpCtx);
  const postAIdx = frontUpCtx.registration.ids.indexOf('postA');
  assert.ok(postAIdx >= 0);
  // Zero a bounded contiguous strip (<= 180 px) of `postA`'s visible pixels in ONE view (`front-up`), creating 1-view
  // `model-foreground-extra` noise alongside 2 stud-artifact views (`front`/`back` = 3 views total) while staying below `railS` score (842).
  let clearedPostA = 0;
  for (let i = 0; i < frontUpCtx.registration.owners.length && clearedPostA < 180; i += 1) {
    if (frontUpCtx.registration.owners[i] === postAIdx && frontUpCtx.frame.mask[i] > 0) {
      frontUpCtx.frame.mask[i] = 0;
      clearedPostA += 1;
    }
  }
  assert.equal(clearedPostA, 180);
  const noiseSel = selectReviewTargets(noiseBase, catalog, noiseContexts, {
    review: state.slopeFresh.review, disambiguate: true,
  });
  assert.equal(noiseSel.ok, true, JSON.stringify(noiseSel.errors));
  const postANoise = noiseSel.suspects.find((s) => s.partId === 'postA');
  assert.ok(postANoise && postANoise.views >= 3 && postANoise.reasons.includes('model-foreground-extra')
    && postANoise.reasons.includes('photo-foreground-extra'), 'fixture setup must give postA both reasons and >=3 views');
  assert.deepEqual(noiseSel.selectedPartIds, ['railS'], '1-view model-foreground-extra noise must not override railS');
});
