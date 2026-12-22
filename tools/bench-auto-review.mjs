/**
 * Phase 42E — independent, whole-model control experiment for
 * `review-part-hypotheses --auto-targets [--adaptive] [--fine-geometry]`.
 *
 * Only this file, the matching test and the verification note were added.
 * Fixtures are built from the production createBuilder + merged catalog,
 * validated with STRICT_OPTS, and projected from a hidden truth model into
 * synthetic multi-view PNGs with SHA double-bound analytic masks.  The real
 * CLI is spawned with --auto-targets and without --part-id/--alternatives.
 *
 * All temporary files live under a fresh os.tmpdir directory and are removed
 * in a finally block.  The tool writes only stable machine-readable JSON to
 * stdout; nothing is uploaded, written back, committed or built.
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
import { projectVisibleOwners } from '../src/core/repair/visibility.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-review-part-hypotheses/1';
const GENERATOR = 'phase42-independent-auto-review-bench/1';
const SIZE = 224;
const MAX_TRIALS = 24;
const MAX_RETAKES = 3;
const FINE_HARD_MAX_CANDIDATES = 16;
const FINE_MIN_CANDIDATES = 8;
const SYNTHETIC_METHOD = 'synthetic analytic projection from truth model (not real photography)';

const MODES = Object.freeze([
  Object.freeze({ id: 'default', flags: Object.freeze([]) }),
  Object.freeze({ id: 'adaptiveFine', flags: Object.freeze(['--adaptive', '--fine-geometry']) }),
]);

const VIEWS = Object.freeze([
  { id: 'front', az: 0, el: 0 },
  { id: 'right', az: 90, el: 0 },
  { id: 'back', az: 180, el: 0 },
  { id: 'left', az: 270, el: 0 },
  { id: 'front-up', az: 0, el: 35 },
  { id: 'right-up', az: 90, el: 35 },
  { id: 'back-up', az: 180, el: 35 },
  { id: 'left-up', az: 270, el: 35 },
]);

const SLOT_SPECS = Object.freeze([
  Object.freeze({ key: 'a', id: 'postA', stud: 12 }),
  Object.freeze({ key: 'b', id: 'postB', stud: 24 }),
]);

const SCENARIOS = Object.freeze({
  brickPlateB: Object.freeze({
    id: 'brickPlateB', kind: 'brick-plate',
    truth: Object.freeze({ a: '3004', b: '3004' }),
    baseline: Object.freeze({ a: '3004', b: '3023' }),
  }),
  plateBrickA: Object.freeze({
    id: 'plateBrickA', kind: 'plate-brick',
    truth: Object.freeze({ a: '3023', b: '3004' }),
    baseline: Object.freeze({ a: '3004', b: '3004' }),
  }),
  curvedB: Object.freeze({
    id: 'curvedB', kind: 'curved-surface',
    truth: Object.freeze({ a: '3004', b: '37352' }),
    baseline: Object.freeze({ a: '3004', b: '3023' }),
  }),
  slopeB: Object.freeze({
    id: 'slopeB', kind: 'slope',
    truth: Object.freeze({ a: '3004', b: '3298' }),
    baseline: Object.freeze({ a: '3004', b: '3004' }),
  }),
  correctBaseline: Object.freeze({
    id: 'correctBaseline', kind: 'correct-baseline',
    truth: Object.freeze({ a: '3004', b: '3004' }),
    baseline: Object.freeze({ a: '3004', b: '3004' }),
  }),
  lockedNegative: Object.freeze({
    id: 'lockedNegative', kind: 'protection-lock',
    truth: Object.freeze({ a: '3004', b: '3004' }),
    baseline: Object.freeze({ a: '3004', b: '3023' }),
    lockMismatch: true,
  }),
});

const SUITES = Object.freeze({
  full: Object.freeze(Object.keys(SCENARIOS).sort()),
  quick: Object.freeze(['brickPlateB', 'correctBaseline', 'lockedNegative']),
});

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = Object.freeze({
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
});

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const jsonOf = (v) => JSON.stringify(v);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

const stableJson = (value) => JSON.stringify(canonical(value));

function compactText(value, max = 200) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function poseOf(part) {
  if (!isRecord(part)) return null;
  return canonical({
    part: part.part,
    at: part.at,
    up: part.up ?? '+y',
    rot: part.rot ?? 0,
    snot: part.snot ?? 0,
    snap: part.snap ?? null,
  });
}

function fileList(dir) {
  const rows = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      rows.push(rel);
      if (entry.isDirectory()) walk(full);
      else rows.push(`${rel}@${sha256Hex(fs.readFileSync(full))}`);
    }
  };
  walk(dir);
  return rows.sort();
}

/** Digest of relative fixture paths + bytes; never includes or leaks the temp root. */
function fixtureDigest(dir) {
  return sha256Hex(Buffer.from(fileList(dir).join('\n'), 'utf8'));
}

function buildModel(parts, lockIds = []) {
  const b = createBuilder({ catalog, meta: { name: 'phase42-independent-whole', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }); // 4x8 plate, different from phase40/41 bases
  b.add('3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 }); // static reference
  b.add('3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 }); // static reference
  b.add(parts.a, 4, { id: 'postA', on: 'deck', stud: 12, step: 2 }); // candidate slot A
  b.add(parts.b, 4, { id: 'postB', on: 'deck', stud: 24, step: 2 }); // candidate slot B
  const model = b.model();
  for (const id of lockIds) {
    const part = model.parts.find((p) => p && p.id === id);
    if (part) part.locked = true;
  }
  return model;
}

/** Expected mismatches are derived only from truth/baseline coordinates and connectors. */
function diffAgainstTruth(truth, baseline) {
  const byId = new Map(truth.parts.filter((p) => isRecord(p) && typeof p.id === 'string').map((p) => [p.id, p]));
  const rows = [];
  for (const part of baseline.parts) {
    if (!isRecord(part) || typeof part.id !== 'string') continue;
    const target = byId.get(part.id);
    if (!target || stableJson(poseOf(part)) !== stableJson(poseOf(target))) {
      rows.push(canonical({
        id: part.id,
        part: part.part,
        at: part.at,
        snap: part.snap ?? null,
        truthPart: target?.part ?? null,
        truthAt: target?.at ?? null,
        truthSnap: target?.snap ?? null,
      }));
    }
  }
  return rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function mismatchCount(model, truth) {
  return diffAgainstTruth(truth, model).length;
}

function ownerColor(id) {
  const palette = [
    [198, 62, 58], [58, 126, 194], [54, 153, 102],
    [221, 154, 48], [142, 98, 190], [48, 164, 172],
  ];
  const text = typeof id === 'string' ? id : '';
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return palette[h % palette.length];
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** All binary fixtures are synthetic projections of the truth model, never of the wrong model. */
async function writeFixture(root, scenario, expected) {
  const lockIds = scenario.lockMismatch ? expected.map((row) => row.id) : [];
  const truth = buildModel(scenario.truth);
  const baseline = buildModel(scenario.baseline, lockIds);
  const truthCheck = validate(truth, catalog, STRICT_OPTS);
  const baselineCheck = validate(baseline, catalog, STRICT_OPTS);
  const photosDir = path.join(root, 'photos');
  const masksDir = path.join(root, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];

  for (const view of VIEWS) {
    const raster = projectVisibleOwners(truth, catalog, {
      az: view.az, el: view.el, w: SIZE, h: SIZE, pad: 0.08,
    });
    const raw = Buffer.alloc(SIZE * SIZE * 4);
    const rawMask = Buffer.alloc(SIZE * SIZE * 4);
    for (let i = 0; i < raster.mask.length; i += 1) {
      const on = raster.mask[i] === 1;
      const [r, g, b] = on ? ownerColor(raster.ids[i]) : [246, 246, 243];
      raw[i * 4] = r;
      raw[i * 4 + 1] = g;
      raw[i * 4 + 2] = b;
      raw[i * 4 + 3] = 255;
      const maskValue = on ? 255 : 0;
      rawMask[i * 4] = maskValue;
      rawMask[i * 4 + 1] = maskValue;
      rawMask[i * 4 + 2] = maskValue;
      rawMask[i * 4 + 3] = 255;
    }
    const photo = await sharp(raw, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
    const mask = await sharp(rawMask, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
    const name = `${view.id}.png`;
    fs.writeFileSync(path.join(photosDir, name), photo);
    fs.writeFileSync(path.join(masksDir, name), mask);
    manifest.push({
      id: view.id,
      file: name,
      kind: 'exterior',
      azimuth: view.az,
      elevation: view.el,
      width: SIZE,
      height: SIZE,
      sha256: sha256Hex(photo),
      foregroundMask: {
        file: path.join(masksDir, name),
        photoSha256: sha256Hex(photo),
        sha256: sha256Hex(mask),
        method: SYNTHETIC_METHOD,
        reviewed: true,
        note: 'synthetic; not real photography',
      },
    });
  }

  const modelFile = path.join(root, 'model.brick.json');
  const photosFile = path.join(root, 'photos.json');
  writeJson(modelFile, baseline);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    truth, baseline, truthCheck, baselineCheck, modelFile, photosFile, photosDir, masksDir,
    lockIds,
  };
}

function runCli(fixture, mode) {
  const flags = [
    'review-part-hypotheses', fixture.modelFile,
    '--photos', fixture.photosFile,
    '--dir', fixture.photosDir,
    '--mask-dir', fixture.masksDir,
    '--auto-targets',
    '--max-trials', String(MAX_TRIALS),
    '--max-retakes', String(MAX_RETAKES),
    ...mode.flags,
  ];
  const res = spawnSync(process.execPath, [CLI, ...flags], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, signal: res.signal, json, stderr: compactText(res.stderr || '', 500) };
}

function partById(model, id) {
  return Array.isArray(model?.parts) ? model.parts.find((p) => isRecord(p) && p.id === id) || null : null;
}

const r6 = (v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v);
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
  ])].sort();
  const rows = [];
  for (const id of ids) {
    const truthPart = partById(truth, id);
    const modelPart = partById(model, id);
    if (!truthPart || !modelPart) {
      rows.push(canonical({ id, reason: !truthPart ? 'missing-in-truth' : 'missing-in-candidate' }));
      continue;
    }
    const a = poseOf(truthPart);
    const b = poseOf(modelPart);
    if (stableJson(a) === stableJson(b)) continue;
    const fields = {};
    for (const key of ['part', 'at', 'up', 'rot', 'snot', 'snap']) {
      if (stableJson(a[key]) !== stableJson(b[key])) fields[key] = { truth: a[key], candidate: b[key] };
    }
    rows.push(canonical({ id, fields }));
  }
  return rows;
}

/** Real contact pairs from the production connector generator and matcher. */
function contactPairsOf(model) {
  const rows = [];
  const parts = Array.isArray(model?.parts) ? model.parts.filter((p) => isRecord(p) && typeof p.id === 'string') : [];
  for (let i = 0; i < parts.length; i += 1) {
    for (let j = i + 1; j < parts.length; j += 1) {
      const a = parts[i];
      const b = parts[j];
      const defA = catalog.parts[a.part];
      const defB = catalog.parts[b.part];
      if (!isRecord(defA) || !isRecord(defB)) continue;
      const connA = partConnectors(a, defA);
      const connB = partConnectors(b, defB);
      const endpoints = [];
      for (const s of connA.studs || []) {
        for (const r of connB.receptors || []) {
          if (connectorPairMatches(s, r)) endpoints.push(canonical({
            from: a.id, to: b.id, stud: endpointOf(a, s), receptor: endpointOf(b, r),
          }));
        }
      }
      for (const s of connB.studs || []) {
        for (const r of connA.receptors || []) {
          if (connectorPairMatches(s, r)) endpoints.push(canonical({
            from: b.id, to: a.id, stud: endpointOf(b, s), receptor: endpointOf(a, r),
          }));
        }
      }
      if (endpoints.length) {
        rows.push(canonical({ pair: [a.id, b.id], endpoints: endpoints.sort((x, y) => (stableJson(x) < stableJson(y) ? -1 : 1)) }));
      }
    }
  }
  return rows.sort((x, y) => (stableJson(x) < stableJson(y) ? -1 : 1));
}

function contactDiff(truthPairs, modelPairs) {
  const keysOf = (pairs) => new Set(pairs.map((row) => stableJson(row)));
  const truthKeys = keysOf(truthPairs);
  const modelKeys = keysOf(modelPairs);
  const missing = [...truthKeys].filter((key) => !modelKeys.has(key));
  const extra = [...modelKeys].filter((key) => !truthKeys.has(key));
  const matchedPairs = [...truthKeys].filter((key) => modelKeys.has(key));
  return canonical({
    truthPairCount: truthPairs.length,
    candidatePairCount: modelPairs.length,
    matchedPairs: matchedPairs.length,
    missing,
    extra,
    errorKeys: [...missing, ...extra].sort(),
  });
}

const unavailableEvaluation = (reason, detail = null) => canonical({
  available: false,
  unavailableReason: reason,
  detail,
  matchesTruth: false,
  physicalGain: null,
  poseGain: null,
  connectionGain: null,
  replayed: false,
  recomputeOk: false,
  validateOk: false,
  replayConsistent: false,
  poseDiffs: null,
  connectionDiff: null,
  contactPairs: null,
});

/** Replay every CLI change onto a baseline clone; never relocate a candidate to a preset truth slot. */
function evaluateHypothesis(fixture, expected, hypothesis) {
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
  let recomputeOk = false;
  let recomputeError = null;
  try { recompute(model, catalog); recomputeOk = true; } catch (error) { recomputeError = compactText(error?.message); }
  if (!recomputeOk) return unavailableEvaluation('recompute-failed', recomputeError);
  const check = validate(model, catalog, STRICT_OPTS);
  if (check.ok !== true) return unavailableEvaluation('candidate-invalid', compactText(stableJson(check.errors)));
  const replayMismatches = [];
  for (const change of changes) {
    const replayed = partById(model, change.partId);
    if (!replayed || stableJson(poseOf(replayed)) !== stableJson(poseOf(change.after))) {
      replayMismatches.push(canonical({
        id: change.partId, after: poseOf(change.after), replayed: replayed ? poseOf(replayed) : null,
      }));
    }
  }
  if (replayMismatches.length) {
    return { ...unavailableEvaluation('after-not-replayable', compactText(stableJson(replayMismatches))),
      replayed: true, recomputeOk: true, validateOk: true, replayConsistent: false };
  }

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
    available: true,
    unavailableReason: null,
    detail: null,
    matchesTruth,
    physicalGain: strictSubset && poseGain > 0 ? poseGain : 0,
    poseGain: strictSubset ? poseGain : 0,
    connectionGain: strictSubset ? connectionGain : 0,
    strictSubset,
    replayed: true,
    recomputeOk: true,
    validateOk: true,
    replayConsistent: true,
    changedIds: changes.map((change) => change.partId),
    poseDiffs,
    baselinePoseDiffsCount: basePoseDiffs.length,
    connectionDiff,
    baselineConnectionDiff: baselineDiff,
    contactPairs: candidateContacts,
    mismatchCount: expected.length,
  });
}

const compactEvaluation = (value) => canonical({
  available: value.available === true,
  unavailableReason: value.unavailableReason ?? null,
  matchesTruth: value.matchesTruth === true,
  physicalGain: value.available === true ? value.physicalGain : null,
  poseGain: value.available === true ? value.poseGain : null,
  connectionGain: value.available === true ? value.connectionGain : null,
  replayed: value.replayed === true,
  recomputeOk: value.recomputeOk === true,
  validateOk: value.validateOk === true,
  replayConsistent: value.replayConsistent === true,
  poseDiffs: Array.isArray(value.poseDiffs) ? value.poseDiffs.slice(0, 4) : null,
  connectionDiff: value.connectionDiff ? canonical({
    matchedPairs: value.connectionDiff.matchedPairs,
    missingCount: value.connectionDiff.missing.length,
    extraCount: value.connectionDiff.extra.length,
    errorKeys: value.connectionDiff.errorKeys.slice(0, 4),
  }) : null,
});

/** Correct part number but wrong pose/connector: must never earn a positive gain. */
function poseNegativeControl(fixture, expected) {
  const rows = [];
  for (const mismatch of expected) {
    const base = partById(fixture.baseline, mismatch.id);
    const truth = partById(fixture.truth, mismatch.id);
    if (!base || !truth || typeof mismatch.truthPart !== 'string' || !Array.isArray(truth.at)) continue;
    const correctPart = structuredClone(base);
    correctPart.part = mismatch.truthPart;
    const wrongAt = structuredClone(correctPart);
    wrongAt.at = [truth.at[0] + 1, truth.at[1], truth.at[2]];
    delete wrongAt.snap; // replayable wrong pose: no declared connector to reset it
    rows.push(canonical({
      id: `POSE-AT-${mismatch.id}`,
      label: 'correct-part-wrong-at-no-snap',
      changes: [{ partId: mismatch.id, after: wrongAt }],
      evaluation: compactEvaluation(evaluateHypothesis(fixture, expected, { changes: [{ partId: mismatch.id, after: wrongAt }] })),
    }));
    if (isRecord(base.snap) && Number.isInteger(base.snap.stud)) {
      const wrongSnap = structuredClone(correctPart);
      wrongSnap.snap = { ...base.snap, stud: base.snap.stud + 1 };
      const probe = structuredClone(fixture.baseline);
      const probeIndex = probe.parts.findIndex((p) => isRecord(p) && p.id === mismatch.id);
      if (probeIndex >= 0) {
        probe.parts[probeIndex] = structuredClone(wrongSnap);
        try {
          recompute(probe, catalog);
          const replayed = partById(probe, mismatch.id);
          if (replayed && Array.isArray(replayed.at)) wrongSnap.at = [...replayed.at];
        } catch { /* unavailable will be reported by the evaluator */ }
      }
      rows.push(canonical({
        id: `POSE-SNAP-${mismatch.id}`,
        label: 'correct-part-wrong-snap',
        changes: [{ partId: mismatch.id, after: wrongSnap }],
        evaluation: compactEvaluation(evaluateHypothesis(fixture, expected, { changes: [{ partId: mismatch.id, after: wrongSnap }] })),
      }));
    }
  }
  return rows;
}

function compactIssue(row) {
  if (!isRecord(row)) return compactText(row, 200);
  return canonical({
    code: compactText(row.code, 80),
    stage: typeof row.stage === 'string' ? row.stage : null,
    partId: typeof row.partId === 'string' ? row.partId : null,
    msg: compactText(row.msg || row.error, 200),
  });
}

function summarizeRun({ scenario, fixture, expected, mode, cli, before, after }) {
  const report = cli.json;
  const usable = cli.status === 0 && report?.ok === true && report?.format === FORMAT
    && Array.isArray(report.errors) && report.errors.length === 0;
  const base = {
    mode: mode.id,
    flags: [...mode.flags],
    cli: {
      command: 'review-part-hypotheses',
      flags: ['--auto-targets', '--max-trials', String(MAX_TRIALS), '--max-retakes', String(MAX_RETAKES), ...mode.flags],
      autoTargets: true,
      partIdHint: false,
      alternativesHint: false,
      status: cli.status,
      signal: cli.signal ?? null,
      ok: report?.ok ?? null,
      format: report?.format ?? null,
      errors: Array.isArray(report?.errors) ? report.errors.map(compactIssue) : [],
      stderr: compactText(cli.stderr, 200),
      unavailable: !usable,
      unavailableReason: usable ? null : compactText(
        cli.stderr || stableJson(report?.errors) || `CLI exit=${cli.status} without readable JSON`, 300,
      ),
    },
    inputs: {
      beforeDigest: before,
      afterDigest: after,
      unchangedOnDisk: before === after,
      reportSummary: isRecord(report?.stats?.inputs) ? canonical(report.stats.inputs) : null,
    },
    safety: {
      applied: report?.applied ?? null,
      identityAccepted: report?.identityAccepted ?? null,
    },
  };
  if (!usable) return base;

  const selected = Array.isArray(report.selection?.selectedPartIds)
    ? [...report.selection.selectedPartIds].sort() : [];
  const expectedIds = expected.map((row) => row.id);
  const selection = report.selection || {};
  const physical = report.physical || {};
  const ranking = report.ranking || {};
  const retakes = report.retakes || {};
  const fine = isRecord(report.fineGeometry) ? report.fineGeometry : null;
  const hypotheses = new Map((Array.isArray(physical.hypotheses) ? physical.hypotheses : [])
    .filter((h) => isRecord(h) && typeof h.id === 'string')
    .map((h) => [h.id, h]));

  const candidates = (Array.isArray(ranking.ranked) ? ranking.ranked : []).map((row, index) => {
    const hypothesis = hypotheses.get(row?.id);
    const evaluated = hypothesis ? evaluateHypothesis(fixture, expected, hypothesis)
      : unavailableEvaluation('hypothesis-missing');
    const change = Array.isArray(hypothesis?.changes) ? hypothesis.changes[0] : null;
    const connection = evaluated.connectionDiff;
    return canonical({
      id: row?.id ?? null,
      rank: index + 1,
      part: isRecord(change?.after) ? change.after.part : null,
      at: isRecord(change?.after) ? change.after.at : null,
      evaluationAvailable: evaluated.available === true,
      unavailableReason: evaluated.unavailableReason ?? null,
      matchedTruthPose: evaluated.available === true && evaluated.matchesTruth === true,
      physicalGain: evaluated.available === true ? evaluated.physicalGain : null,
      poseGain: evaluated.available === true ? evaluated.poseGain : null,
      connectionGain: evaluated.available === true ? evaluated.connectionGain : null,
      replayConsistent: evaluated.replayConsistent === true,
      poseDiffs: Array.isArray(evaluated.poseDiffs) ? evaluated.poseDiffs.slice(0, 8) : null,
      connectionDiff: connection ? canonical({
        matchedPairs: connection.matchedPairs,
        missingCount: connection.missing.length,
        extraCount: connection.extra.length,
        errorKeys: connection.errorKeys.slice(0, 8),
      }) : null,
      contactPairCount: Array.isArray(evaluated.contactPairs) ? evaluated.contactPairs.length : null,
      support: Number.isInteger(row?.support) ? row.support : null,
      regress: Number.isInteger(row?.regress) ? row.regress : null,
      verdict: typeof row?.verdict === 'string' ? row.verdict : null,
      netPixels: Number.isFinite(row?.netPixels) ? row.netPixels : null,
      indistinguishableWith: Array.isArray(row?.indistinguishableWith) ? [...row.indistinguishableWith].sort() : [],
    });
  });
  const truthRows = candidates.filter((row) => row.matchedTruthPose);
  const fineRows = fine && Array.isArray(fine.rows) ? fine.rows.map((row) => canonical({
    id: row?.id ?? null,
    delta: Number.isFinite(row?.delta) ? row.delta : null,
    support: Number.isInteger(row?.support) ? row.support : null,
    regress: Number.isInteger(row?.regress) ? row.regress : null,
    views: Number.isInteger(row?.views) ? row.views : Array.isArray(row?.views) ? row.views.length : null,
  })) : [];
  const stageFine = isRecord(report.stats?.stages?.fineGeometry) ? report.stats.stages.fineGeometry : null;
  const fineCapFromReport = fine?.budget?.maxCandidates ?? stageFine?.budget?.maxCandidates;
  const fineCapFromStage = Number.isInteger(stageFine?.budget) ? stageFine.budget : null;
  const fineCap = Number.isInteger(fineCapFromReport) ? fineCapFromReport : fineCapFromStage;
  const fineCapSource = Number.isInteger(fineCapFromReport) ? 'fine.budget.maxCandidates'
    : fineCap !== null ? 'stats.stages.fineGeometry.budget' : null;
  const fineBudgetValid = Number.isInteger(fineCap) && fineCap >= FINE_MIN_CANDIDATES && fineCap <= FINE_HARD_MAX_CANDIDATES;
  const fineCodes = [...(Array.isArray(fine?.warnings) ? fine.warnings : []), ...(Array.isArray(fine?.errors) ? fine.errors : [])]
    .map((row) => compactText(row?.code, 80));
  const fineTruncated = fine?.stats?.truncated === true || fine?.budget?.truncated === true
    || stageFine?.truncated === true || fineCodes.includes('candidates-truncated');
  const hypothesisCount = Array.isArray(physical.hypotheses) ? physical.hypotheses.length : 0;
  const fineUncovered = Boolean(fine && Number.isInteger(fineCap) && hypothesisCount > fineCap && fineRows.length < hypothesisCount);
  const bestId = typeof ranking.bestId === 'string' ? ranking.bestId : null;
  const best = candidates.find((row) => row.id === bestId) || null;
  const decision = typeof ranking.decision === 'string' ? ranking.decision : null;
  const uniqueSuggestion = decision === 'review-candidate' && bestId !== null;
  const blocked = [
    ...(Array.isArray(selection.blocked) ? selection.blocked : []),
    ...(Array.isArray(physical.blocked) ? physical.blocked : []),
  ].map(compactIssue);
  const reasons = {
    selection: Array.isArray(selection.reasons) ? [...selection.reasons] : [],
    ranking: Array.isArray(ranking.reasons) ? [...ranking.reasons] : [],
    blockedCodes: [...new Set(blocked.map((row) => row.code).filter(Boolean))].sort(),
  };

  return {
    ...base,
    selection: {
      selected,
      suspects: (Array.isArray(selection.suspects) ? selection.suspects : []).map((row) => canonical({
        id: row?.partId ?? null,
        score: Number.isFinite(row?.score) ? row.score : null,
        views: Number.isInteger(row?.views) ? row.views : null,
        reasons: Array.isArray(row?.reasons) ? [...row.reasons] : [],
      })),
      stats: isRecord(selection.stats) ? canonical(selection.stats) : null,
      localized: expectedIds.length > 0
        ? selected.length === 1 && expectedIds.includes(selected[0])
        : selected.length === 0,
      notLocatedIds: expectedIds.filter((id) => !selected.includes(id)),
      falsePositiveIds: selected.filter((id) => !expectedIds.includes(id)),
    },
    candidates: {
      hypothesisCount: Array.isArray(physical.hypotheses) ? physical.hypotheses.length : 0,
      rankedCount: candidates.length,
      evaluated: Number.isInteger(physical.stats?.evaluated) ? physical.stats.evaluated : null,
      combinations: Number.isInteger(physical.stats?.combinations) ? physical.stats.combinations : null,
      optionsGenerated: Number.isInteger(physical.stats?.optionsGenerated) ? physical.stats.optionsGenerated : null,
      truncated: typeof physical.stats?.truncated === 'boolean' ? physical.stats.truncated : null,
      candidatesTruncated: Number.isInteger(physical.stats?.candidatesTruncated) ? physical.stats.candidatesTruncated : null,
      baselineMismatchCount: expected.length,
      truthInRanking: truthRows.length > 0,
      truthRank: truthRows.length ? Math.min(...truthRows.map((row) => row.rank)) : null,
      truthRows,
      rows: candidates,
      improvedNonTruth: candidates.filter((row) => row.verdict === 'improved' && !row.matchedTruthPose)
        .map((row) => canonical({ id: row.id, rank: row.rank, part: row.part, netPixels: row.netPixels })),
    },
    fineGeometry: {
      enabled: mode.flags.includes('--fine-geometry'),
      present: fine !== null,
      ok: fine?.ok ?? null,
      available: fine?.available ?? null,
      skipped: fine?.skipped ?? null,
      reason: fine?.reason ?? null,
      errors: Array.isArray(fine?.errors) ? fine.errors.map(compactIssue) : [],
      warnings: Array.isArray(fine?.warnings) ? fine.warnings.map(compactIssue) : [],
      rows: fineRows,
      maxCandidates: fineCap,
      expanded: fine?.budget?.expanded ?? null,
      maxCandidatesSource: fineCapSource,
      budgetValid: fineBudgetValid,
      hardUpperBound: FINE_HARD_MAX_CANDIDATES,
      rowsWithinBudget: Number.isInteger(fineCap) ? fineRows.length <= fineCap : null,
      uncoveredCandidates: fineUncovered,
      uncoveredMarked: fineUncovered === false || fineTruncated === true,
      truncated: fineTruncated,
      candidateCount: Number.isInteger(fine?.stats?.candidates) ? fine.stats.candidates : hypothesisCount,
      candidatesEvaluated: Number.isInteger(fine?.stats?.candidatesEvaluated) ? fine.stats.candidatesEvaluated : fineRows.length,
      truthDelta: truthRows.length ? fineRows.find((row) => truthRows.some((t) => t.id === row.id))?.delta ?? null : null,
      maxDelta: fineRows.length ? Math.max(...fineRows.map((row) => row.delta ?? -Infinity)) : null,
      stage: isRecord(report.stats?.stages?.fineGeometry) ? canonical(report.stats.stages.fineGeometry) : null,
    },
    adaptive: {
      requested: report.stats?.inputs?.adaptive === true,
      reported: report.stats?.stages?.physical?.adaptiveReported === true,
      stats: isRecord(physical.stats?.adaptive) ? canonical({
        enabled: physical.stats.adaptive.enabled,
        rounds: Array.isArray(physical.stats.adaptive.rounds) ? physical.stats.adaptive.rounds.length : null,
        stopReason: physical.stats.adaptive.stopReason ?? null,
        exhaustive: physical.stats.adaptive.exhaustive ?? null,
        catalogCoverage: physical.stats.adaptive.catalogCoverage ?? null,
      }) : null,
    },
    decision: {
      ranking: decision,
      bestId,
      reasons: reasons.ranking,
      uniqueSuggestion,
      suggestionIsTruth: best?.matchedTruthPose === true,
      suggestionPhysicalGain: best?.physicalGain ?? 0,
      falsePositiveSuggestion: uniqueSuggestion && best?.matchedTruthPose !== true,
    },
    retakes: {
      summary: isRecord(retakes.summary) ? canonical(retakes.summary) : null,
      suggestions: (Array.isArray(retakes.suggestions) ? retakes.suggestions : []).map((row) => canonical({
        kind: row?.kind ?? null,
        partIds: Array.isArray(row?.partIds) ? [...row.partIds] : [],
        azimuth: row?.azimuth ?? null,
        elevation: row?.elevation ?? null,
      })),
    },
    abstention: {
      notLocatedIds: expectedIds.filter((id) => !selected.includes(id)),
      reasons,
      blocked,
      insufficient: ['insufficient', 'keep', 'ambiguous', null].includes(decision),
      noCandidates: candidates.length === 0,
    },
    warnings: (Array.isArray(report.warnings) ? report.warnings : []).map(compactIssue),
  };
}

function strippedInputSummary(run) {
  const value = run?.inputs?.reportSummary;
  if (!isRecord(value)) return null;
  const copy = canonical(value);
  delete copy.adaptive;
  delete copy.fineGeometry;
  return copy;
}

function compareModes(runs) {
  const [first, second] = MODES.map((mode) => runs[mode.id]);
  if (!first || !second || first.cli.unavailable || second.cli.unavailable) return null;
  return canonical({
    selectionStable: stableJson(first.selection.selected) === stableJson(second.selection.selected),
    decisionStable: stableJson(first.decision.ranking) === stableJson(second.decision.ranking)
      && stableJson(first.decision.bestId) === stableJson(second.decision.bestId),
    inputSummaryUnchanged: stableJson(strippedInputSummary(first)) === stableJson(strippedInputSummary(second)),
    onDiskUnchanged: first.inputs.unchangedOnDisk === true && second.inputs.unchangedOnDisk === true,
    truthRank: Object.fromEntries(MODES.map((mode) => [mode.id, runs[mode.id]?.candidates?.truthRank ?? null])),
    truthDelta: Object.fromEntries(MODES.map((mode) => [mode.id, runs[mode.id]?.fineGeometry?.truthDelta ?? null])),
  });
}

function buildFindings(scenarios) {
  const runs = scenarios.flatMap((s) => MODES.map((m) => ({ scenario: s.id, mode: m.id, run: s.runs[m.id] })));
  const unavailable = runs.filter(({ run }) => run?.cli?.unavailable);
  const truthRanked = runs.filter(({ run }) => run?.candidates?.truthInRanking);
  const unique = runs.filter(({ run }) => run?.decision?.uniqueSuggestion);
  const writeback = runs.filter(({ run }) => (run?.safety?.applied ?? 0) > 0 || run?.safety?.identityAccepted === true);
  const falseSelection = runs.filter(({ run }) => (run?.selection?.falsePositiveIds || []).length > 0);
  const falseSuggestion = runs.filter(({ run }) => run?.decision?.falsePositiveSuggestion === true);
  const unlocated = runs.filter(({ run }) => (run?.selection?.notLocatedIds || []).length > 0);
  const truncated = runs.filter(({ run }) => run?.candidates?.truncated === true);
  const fineUnavailable = runs.filter(({ run }) => run?.fineGeometry?.present === true
    && (run.fineGeometry.available !== true || run.fineGeometry.ok !== true));
  const fineBadBudget = runs.filter(({ run }) => run?.fineGeometry?.enabled === true
    && run.fineGeometry.present === true && run.fineGeometry.budgetValid !== true);
  const fineUnmarked = runs.filter(({ run }) => run?.fineGeometry?.uncoveredCandidates === true
    && run.fineGeometry.uncoveredMarked !== true);
  const fineCaps = [...new Set(runs
    .filter(({ run }) => run?.fineGeometry?.enabled === true)
    .map(({ run }) => run.fineGeometry.maxCandidates)
    .filter((v) => Number.isInteger(v)))].sort((a, b) => a - b);
  const poseNegatives = scenarios.flatMap((s) => (s.poseNegativeControl || []).map((row) => ({ scenario: s.id, row })));
  const poseNegativeGain = poseNegatives.filter(({ row }) => row.evaluation?.physicalGain > 0 || row.evaluation?.matchesTruth === true)
    .map(({ scenario, row }) => `${scenario}/${row.id}`).sort();
  const nonTruthImproved = runs.flatMap(({ scenario, mode, run }) => (run?.candidates?.improvedNonTruth || [])
    .map((row) => ({ scenario, mode, id: row.id, part: row.part, rank: row.rank, netPixels: row.netPixels })));
  const pairs = (rows) => rows.map(({ scenario, mode }) => `${scenario}/${mode}`).sort();
  return canonical([
    { code: 'cli-unavailable', count: unavailable.length, pairs: pairs(unavailable) },
    { code: 'truth-pose-ranked', count: truthRanked.length, pairs: pairs(truthRanked) },
    { code: 'unique-suggestion', count: unique.length, pairs: pairs(unique) },
    { code: 'actual-writeback', count: writeback.length, pairs: pairs(writeback) },
    { code: 'false-positive-selection', count: falseSelection.length, pairs: pairs(falseSelection) },
    { code: 'false-positive-suggestion', count: falseSuggestion.length, pairs: pairs(falseSuggestion) },
    { code: 'not-located', count: unlocated.length, pairs: pairs(unlocated) },
    { code: 'truncated-candidate-space', count: truncated.length, pairs: pairs(truncated) },
    { code: 'fine-evidence-not-available', count: fineUnavailable.length, pairs: pairs(fineUnavailable) },
    { code: 'fine-budget-invalid', count: fineBadBudget.length, pairs: pairs(fineBadBudget) },
    { code: 'fine-uncovered-unmarked', count: fineUnmarked.length, pairs: pairs(fineUnmarked) },
    { code: 'fine-max-candidates-observed', count: fineCaps.length, values: fineCaps, hardUpperBound: FINE_HARD_MAX_CANDIDATES },
    { code: 'pose-negative-false-gain', count: poseNegativeGain.length, pairs: poseNegativeGain },
    { code: 'non-truth-improved', count: nonTruthImproved.length, examples: nonTruthImproved.slice(0, 12) },
  ]);
}

/**
 * Run the real CLI control experiment.  No network, no writes outside a
 * fresh os.tmpdir directory, no writes to the repository, no skips.
 * @param {{suite?: 'full'|'quick'}} options
 */
export async function runExperiment(options = {}) {
  const suite = options.suite === undefined ? 'full' : options.suite;
  if (suite !== 'full' && suite !== 'quick') throw new Error(`unknown suite: ${suite}`);
  const scenarioIds = [...SUITES[suite]].sort();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase42-auto-review-bench-'));
  try {
    const scenarios = [];
    for (const id of scenarioIds) {
      const scenario = SCENARIOS[id];
      const truth = buildModel(scenario.truth);
      const baseline = buildModel(scenario.baseline);
      const expected = diffAgainstTruth(truth, baseline);
      const root = path.join(tmpRoot, id);
      fs.mkdirSync(root, { recursive: true });
      const fixture = await writeFixture(root, scenario, expected);
      if (!fixture.truthCheck.ok || !fixture.baselineCheck.ok) {
        throw new Error(`${id}: truth/baseline must be legal under STRICT_OPTS: ${stableJson([fixture.truthCheck.errors, fixture.baselineCheck.errors])}`);
      }
      const runs = {};
      for (const mode of MODES) {
        const before = fixtureDigest(root);
        const cli = runCli(fixture, mode);
        const after = fixtureDigest(root);
        runs[mode.id] = summarizeRun({ scenario, fixture, expected, mode, cli, before, after });
      }
      scenarios.push(canonical({
        id: scenario.id,
        kind: scenario.kind,
        models: {
          truthValid: fixture.truthCheck.ok === true,
          baselineValid: fixture.baselineCheck.ok === true,
          partCount: baseline.parts.length,
          candidateSlots: SLOT_SPECS.map((slot) => canonical({ id: slot.id, stud: slot.stud })),
          staticReferences: ['railW', 'railS'],
          lockIds: fixture.lockIds,
        },
        expected: {
          mismatchIds: expected.map((row) => row.id),
          rows: expected,
          baselineMismatchCount: expected.length,
        },
        poseNegativeControl: poseNegativeControl(fixture, expected),
        photos: {
          count: VIEWS.length,
          size: [SIZE, SIZE],
          method: SYNTHETIC_METHOD,
          maskBinding: ['sha256', 'photoSha256'],
          source: 'truth-model-orthographic-projection',
        },
        runs,
        comparison: compareModes(runs),
      }));
    }
    const unavailable = scenarios.flatMap((s) => MODES.map((m) => ({ id: `${s.id}/${m.id}`, run: s.runs[m.id] })))
      .filter(({ run }) => run.cli.unavailable);
    const report = canonical({
      generator: GENERATOR,
      suite,
      synthetic: true,
      disclaimer: 'PNG 与前景掩膜均由真值模型的解析正交投影合成，不是实拍，也不代表真实摄影效果；本报告只比较本地 CLI 草稿，不确认零件身份。',
      available: unavailable.length === 0,
      unavailableReason: unavailable.length
        ? `${unavailable[0].id}: ${unavailable[0].run.cli.unavailableReason}` : null,
      experiment: {
        command: 'review-part-hypotheses --auto-targets [--adaptive] [--fine-geometry]',
        noPartIdHint: true,
        noAlternativesHint: true,
        maxTrials: MAX_TRIALS,
        maxRetakes: MAX_RETAKES,
        modes: MODES.map((mode) => canonical({ id: mode.id, flags: mode.flags })),
        fixtureRoot: '<os.tmpdir; cleaned in finally>',
      },
      benchmark: {
        scenarios: scenarioIds,
        modeCount: MODES.length,
        totalRuns: scenarioIds.length * MODES.length,
        viewsPerScenario: VIEWS.length,
      },
      scenarios,
      findings: buildFindings(scenarios),
    });
    return report;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export default runExperiment;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const suiteArg = process.argv[2] || 'full';
  if (suiteArg !== 'full' && suiteArg !== 'quick') {
    process.stderr.write(`usage: node tools/bench-auto-review.mjs [full|quick]\n`);
    process.exitCode = 2;
  } else {
    const report = await runExperiment({ suite: suiteArg });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }
}
