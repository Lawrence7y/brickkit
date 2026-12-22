#!/usr/bin/env node
/**
 * Phase 40C — reproducible SYNTHETIC error-injection correction benchmark.
 *
 * This is an experiment, not a production benchmark and not evidence of real-world gain.
 * It builds controlled synthetic references with the production `createBuilder`, renders
 * independent analytic-orthographic photos/masks, injects a known geometrically-valid
 * displacement, and drives the three REAL correction CLIs (single / group / joint).
 * Protection conditions (explicit lock, user-fact lock, mechanism, frozen field) are
 * applied as negative controls.  The report is machine-readable JSON and is explicitly
 * labelled synthetic.  Nothing is written back to any input; no production code changes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
export const REPORT_FORMAT = 'brickkit-phase40-corrections-bench/1';
export const FORMATS = Object.freeze({
  single: 'brickkit-corrections/1',
  group: 'brickkit-group-corrections/1',
  joint: 'brickkit-joint-corrections/1',
});

// Independent analytic raster constants (same framing idea as phase36-39 acceptance tests).
const PLATE = 0.4;
const PAD = 0.08;
const W = 224;
const H = 112;
const BG = [245, 245, 245];
const VIEWS = Object.freeze([
  { id: 'front', az: 0, el: 0 },
  { id: 'right', az: 90, el: 0 },
  { id: 'back', az: 180, el: 0 },
  { id: 'left', az: 270, el: 0 },
]);

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const rgbOfHex = (hex) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
const clone = (v) => JSON.parse(JSON.stringify(v));
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const catalog = Object.freeze({
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
});
const defs = catalog.parts;

// ---------------------------------------------------------------------------
// Independent analytic orthographic raster (NOT imported from production).
// ---------------------------------------------------------------------------
function boxesOf(model) {
  return model.parts.map((p) => {
    const d = defs[p.part];
    if (!d || !Array.isArray(d.size) || !Number.isFinite(d.h)) throw new Error(`synthetic fixture references unknown catalog part ${p.part}`);
    return {
      id: p.id, part: p.part, color: p.color,
      box: [p.at[0], p.at[0] + d.size[0], p.at[1] * PLATE, (p.at[1] + d.h) * PLATE, p.at[2], p.at[2] + d.size[1]],
    };
  });
}

function frameFor(boxes, az, el, w, h) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const b of boxes) {
    minX = Math.min(minX, b[0]); maxX = Math.max(maxX, b[1]);
    minY = Math.min(minY, b[2]); maxY = Math.max(maxY, b[3]);
    minZ = Math.min(minZ, b[4]); maxZ = Math.max(maxZ, b[5]);
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
  const u0 = Math.cos(a), u2 = -Math.sin(a);
  const v0 = -Math.sin(a) * Math.sin(e), v1 = Math.cos(e), v2 = -Math.cos(a) * Math.sin(e);
  let hw = 0, hh = 0;
  for (let i = 0; i < 8; i += 1) {
    const dx = ((i & 1) ? maxX : minX) - cx;
    const dy = ((i & 2) ? maxY : minY) - cy;
    const dz = ((i & 4) ? maxZ : minZ) - cz;
    hw = Math.max(hw, Math.abs(dx * u0 + dz * u2));
    hh = Math.max(hh, Math.abs(dx * v0 + dy * v1 + dz * v2));
  }
  if (hw <= 1e-6) hw = 1;
  if (hh <= 1e-6) hh = 1;
  const ar = w / h;
  if (ar > hw / hh) hw = hh * ar; else hh = hw / ar;
  hw *= (1 + PAD); hh *= (1 + PAD);
  const project = (x, y, z) => {
    const dx = x - cx, dy = y - cy, dz = z - cz;
    const xc = dx * u0 + dz * u2;
    const yc = dx * v0 + dy * v1 + dz * v2;
    const depth = dx * Math.sin(a) * Math.cos(e) + dy * Math.sin(e) + dz * Math.cos(a) * Math.cos(e);
    return [(xc / hw + 1) * 0.5 * w, (1 - yc / hh) * 0.5 * h, depth];
  };
  return { project, center: [cx, cy, cz], hw, hh };
}

function analyticRaster(model, az, el, w, h) {
  const items = boxesOf(model);
  const frame = frameFor(items.map((i) => i.box), az, el, w, h);
  const mask = new Uint8Array(w * h);
  const owner = new Int32Array(w * h).fill(-1);
  const depth = new Float64Array(w * h).fill(-Infinity);
  for (let bi = 0; bi < items.length; bi += 1) {
    const b = items[bi].box;
    const corners = [];
    for (const x of [b[0], b[1]]) for (const y of [b[2], b[3]]) for (const z of [b[4], b[5]]) corners.push(frame.project(x, y, z));
    let px0 = Infinity, px1 = -Infinity, py0 = Infinity, py1 = -Infinity, dmax = -Infinity;
    for (const [px, py, d] of corners) {
      px0 = Math.min(px0, px); px1 = Math.max(px1, px);
      py0 = Math.min(py0, py); py1 = Math.max(py1, py);
      dmax = Math.max(dmax, d);
    }
    const x0 = Math.max(0, Math.ceil(px0 - 0.5 - 1e-4));
    const x1 = Math.min(w - 1, Math.floor(px1 - 0.5 + 1e-4));
    const y0 = Math.max(0, Math.ceil(py0 - 0.5 - 1e-4));
    const y1 = Math.min(h - 1, Math.floor(py1 - 0.5 + 1e-4));
    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) {
        const i = py * w + px;
        mask[i] = 1;
        if (dmax > depth[i]) { depth[i] = dmax; owner[i] = bi; }
      }
    }
  }
  return { mask, owner, items, frame };
}

async function makePhotoBuffers(truthModel, az, el, w, h) {
  const raster = analyticRaster(truthModel, az, el, w, h);
  const rawPhoto = Buffer.alloc(w * h * 4);
  const rawMask = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    const item = raster.owner[i] >= 0 ? raster.items[raster.owner[i]] : null;
    const hex = item ? catalog.colors[String(item.color)]?.hex : null;
    const rgb = item && hex ? rgbOfHex(hex) : BG;
    rawPhoto[i * 4] = rgb[0]; rawPhoto[i * 4 + 1] = rgb[1]; rawPhoto[i * 4 + 2] = rgb[2]; rawPhoto[i * 4 + 3] = 255;
    const mv = raster.mask[i] ? 255 : 0;
    rawMask[i * 4] = mv; rawMask[i * 4 + 1] = mv; rawMask[i * 4 + 2] = mv; rawMask[i * 4 + 3] = 255;
  }
  return {
    photo: await sharp(rawPhoto, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer(),
    mask: await sharp(rawMask, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer(),
  };
}

// ---------------------------------------------------------------------------
// Synthetic fixtures built with the PRODUCTION builder (geometrically legal).
// `studShift` is the known injected displacement, in studs, along +z.
// ---------------------------------------------------------------------------
export function buildFixture(kind, studShift, protection = {}) {
  const b = createBuilder({ catalog, meta: { name: `phase40-synthetic-${kind}`, front: '+z' } });
  if (kind === 'single') {
    // Phase36-style asymmetric deep fixture: displacement is in x AND z so four
    // cardinal views are not mirror-duplicates and can separate depth.
    b.add('2356', 4, { id: 'base', at: [0, 0, 0], step: 1 });
    b.add('3003', 14, { id: 'target', at: [2 - studShift, 3, studShift], step: 2 });
    const m = b.model();
    const target = m.parts.find((p) => p.id === 'target');
    if (protection.locked) target.locked = true;
    m.steps = [{ n: 1, title: 'base' }, { n: 2, title: 'target' }];
    return m;
  }
  if (kind === 'group') {
    b.add('3007', 71, { id: 'base', at: [0, 0, 0], step: 1 });
    b.add('3039', 5, { id: 'landmark', on: 'base', stud: 0, step: 2 });
    b.add('3004', 4, { id: 't1', on: 'base', stud: 4 + studShift, step: 2, module: 'tower' });
    b.add('3024', 14, { id: 't2', on: 't1', stud: 0, step: 3, module: 'tower' });
    const m = b.model();
    if (protection.locked) m.parts.find((p) => p.id === 't1').locked = true;
    m.modules = [{ id: 'tower', label: 'tower', parts: ['t1', 't2'] }];
    m.steps = [{ n: 1, title: 'base' }, { n: 2, title: 't1' }, { n: 3, title: 't2' }];
    return m;
  }
  if (kind === 'joint') {
    b.add('41539', 71, { id: 'base', at: [0, 0, 0], step: 1 });
    b.add('3039', 5, { id: 'marker', on: 'base', stud: 0, step: 2 });
    b.add('3022', 4, { id: 'legL', on: 'base', stud: 18 + studShift, step: 2, module: 'legs' });
    b.add('3022', 2, { id: 'legR', on: 'base', stud: 34 + studShift, step: 2, module: 'legs' });
    b.add('3020', 14, { id: 'span', on: 'legL', stud: 0, step: 3, module: 'bridge' });
    b.add('3024', 15, { id: 'tip', on: 'span', stud: 5, step: 4, module: 'bridge' });
    const m = b.model();
    if (protection.locked) m.parts.find((p) => p.id === 'legL').locked = true;
    m.modules = [
      { id: 'legs', label: 'legs', parts: ['legL', 'legR'] },
      { id: 'bridge', label: 'bridge', parts: ['span', 'tip'] },
    ];
    m.steps = [{ n: 1, title: 'base' }, { n: 2, title: 'legs+marker' }, { n: 3, title: 'span' }, { n: 4, title: 'tip' }];
    if (protection.mechanism) m.mechanisms = [{ id: 'hatch', type: 'removable', parts: ['tip'], offset: [0, 3, 0], evidence: ['view_front'] }];
    return m;
  }
  throw new Error(`unknown fixture kind ${kind}`);
}

function targetIdsFor(kind) {
  if (kind === 'single') return ['target'];
  if (kind === 'group') return ['t1', 't2'];
  return ['legL', 'legR', 'span', 'tip'];
}

// Expected connection endpoint for each moved part.  The single fixture is an
// explicit-coordinate placement (no snap in truth), but the recovered trial must
// still land on the real base connector; this map makes that check explicit.
function expectedConnectionsFor(kind) {
  if (kind === 'single') return { target: 'base' };
  if (kind === 'group') return { t1: 'base', t2: 't1' };
  return { legL: 'base', legR: 'base', span: 'legL', tip: 'span' };
}

function truthPoses(model) {
  const out = {};
  for (const p of model.parts) out[p.id] = { part: p.part, at: clone(p.at), rot: p.rot ?? 0, up: p.up ?? '+y', snap: p.snap ? clone(p.snap) : null };
  return out;
}

/**
 * The CLI-facing `studShift` is a fixture-local scalar injection step, not a
 * universal spatial direction.  Report the real geometric delta of every moved
 * part (baseline - truth) so the scalar semantics cannot be misread as "always +z".
 * For a zero-shift (correct-baseline) copy all vectors are exactly [0,0,0].
 */
export function injectionDisplacement(kind, truth, baseline) {
  const ids = targetIdsFor(kind);
  const vectors = {};
  for (const id of ids) {
    const t = truth.parts.find((p) => p.id === id);
    const b = baseline.parts.find((p) => p.id === id);
    if (!t || !b) throw new Error(`injectionDisplacement: missing part ${id}`);
    vectors[id] = {
      at: b.at.map((v, i) => v - t.at[i]),
      snapStud: (Number.isInteger(t.snap?.stud) && Number.isInteger(b.snap?.stud))
        ? b.snap.stud - t.snap.stud : null,
    };
  }
  const ats = Object.values(vectors).map((v) => v.at);
  const uniformAt = ats.length && ats.every((a) => a.every((v, i) => v === ats[0][i])) ? clone(ats[0]) : null;
  return { uniformAt, vectors };
}

// ---------------------------------------------------------------------------
// Fixture writer / CLI runner / integrity helpers.
// ---------------------------------------------------------------------------
async function writeFixture(tmp, baseline, truth, protection = 'none') {
  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(tmp, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];
  for (const v of VIEWS) {
    const { photo, mask } = await makePhotoBuffers(truth, v.az, v.el, W, H);
    fs.writeFileSync(path.join(photosDir, `${v.id}.png`), photo);
    fs.writeFileSync(path.join(masksDir, `${v.id}.png`), mask);
    manifest.push({
      id: `view_${v.id}`, file: `${v.id}.png`, kind: 'exterior', azimuth: v.az,
      elevation: v.el, roll: 0, width: W, height: H, sha256: sha256Hex(photo),
      foregroundMask: { file: `${v.id}.png`, photoSha256: sha256Hex(photo), sha256: sha256Hex(mask), method: 'independent analytic raster', reviewed: true },
    });
  }
  const modelFile = path.join(tmp, 'model.json');
  const photosFile = path.join(tmp, 'photos.json');
  fs.writeFileSync(modelFile, JSON.stringify(baseline, null, 2) + '\n');
  fs.writeFileSync(photosFile, JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos: manifest }, null, 2) + '\n');
  if (protection === 'user-fact') {
    fs.writeFileSync(path.join(tmp, 'observations.json'), JSON.stringify({
      lockedFacts: [{ authority: 'user-confirmed', key: 'phase40-lock', partIds: ['legL'] }],
    }, null, 2) + '\n');
  }
  return { modelFile, photosFile, photosDir, masksDir, modelDigest: sha256Hex(fs.readFileSync(modelFile)) };
}

function fieldFileFor(tmp, modelDigest, entries) {
  const file = path.join(tmp, 'fields.json');
  const sidecar = { format: 'brickkit-field-constraints/1', modelSha256: modelDigest, entries };
  fs.writeFileSync(file, JSON.stringify(sidecar, null, 2) + '\n');
  return file;
}

function frozenBaseEntries() {
  return [{
    partId: 'base', authority: 'user-confirmed',
    confirmed: ['identity', 'color', 'position', 'orientation', 'mechanism', 'connection'],
    search: [],
  }];
}

function fileList(dir) {
  const out = [];
  const walk = (p) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, e.name);
      out.push(path.relative(dir, full));
      if (e.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out.sort();
}

function fileHashes(dir) {
  const out = {};
  for (const rel of fileList(dir)) {
    const full = path.join(dir, rel);
    if (fs.statSync(full).isFile()) out[rel] = sha256Hex(fs.readFileSync(full));
  }
  return out;
}

function firstDiff(a, b) {
  if (a === b) return null;
  if (typeof a !== typeof b) return 'type';
  if (!a || !b || typeof a !== 'object') return 'value';
  if (Array.isArray(a) !== Array.isArray(b)) return 'shape';
  if (Array.isArray(a)) {
    if (a.length !== b.length) return 'length';
    for (let i = 0; i < a.length; i += 1) { const d = firstDiff(a[i], b[i]); if (d) return `[${i}]:${d}`; }
    return null;
  }
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const k of keys) { const d = firstDiff(a[k], b[k]); if (d) return `.${k}:${d}`; }
  return null;
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 240000, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function hasNoIdentityAndNoApply(value, pathLabel = 'root') {
  const problems = [];
  if (!value || typeof value !== 'object') return problems;
  if ('identityAccepted' in value && value.identityAccepted !== false) problems.push(`${pathLabel}.identityAccepted`);
  if (Array.isArray(value)) { value.forEach((v, i) => problems.push(...hasNoIdentityAndNoApply(v, `${pathLabel}[${i}]`))); return problems; }
  for (const [k, v] of Object.entries(value)) problems.push(...hasNoIdentityAndNoApply(v, `${pathLabel}.${k}`));
  return problems;
}

function hasDense(value, label = 'root') {
  if (ArrayBuffer.isView(value) || Buffer.isBuffer(value)) return `${label}:binary`;
  if (Array.isArray(value)) { for (let i = 0; i < value.length; i += 1) { const d = hasDense(value[i], `${label}[${i}]`); if (d) return d; } return null; }
  if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { const d = hasDense(v, `${label}.${k}`); if (d) return d; }
  return null;
}

// ---------------------------------------------------------------------------
// Metric extraction (uniform across the three report formats).
// ---------------------------------------------------------------------------
function trialChanges(trial) {
  if (Array.isArray(trial?.changes)) return trial.changes;
  if (trial?.partId && trial?.after) return [{ partId: trial.partId, after: trial.after }];
  return [];
}

function poseMatches(change, want) {
  if (!want) return false;
  const a = change.after || {};
  if (!Array.isArray(a.at) || !Array.isArray(want.at) || a.at.length !== want.at.length) return false;
  for (let i = 0; i < want.at.length; i += 1) if (a.at[i] !== want.at[i]) return false;
  if ((a.rot ?? 0) !== (want.rot ?? 0)) return false;
  if ((a.up ?? '+y') !== (want.up ?? '+y')) return false;
  const expectedSnap = want.snap || null;
  if (expectedSnap) {
    for (const k of ['on', 'stud', 'receptor', 'under']) {
      if (k in expectedSnap && (a.snap || {})[k] !== expectedSnap[k]) return false;
    }
  }
  return true;
}

function trialRecovers(trial, ids, poses, { requireIdentity = false } = {}) {
  const changes = trialChanges(trial);
  return ids.every((id) => {
    const c = changes.find((x) => x.partId === id);
    if (!c || !poseMatches(c, poses[id])) return false;
    if (requireIdentity && c.after.part !== poses[id].part) return false;
    return true;
  });
}

function trialConnectionsMatch(trial, ids, connections) {
  const changes = trialChanges(trial);
  return ids.every((id) => {
    const want = connections[id];
    if (!want) return true;
    const c = changes.find((x) => x.partId === id);
    return Boolean(c && c.after?.snap?.on === want);
  });
}

function analyzeRecovery(json, ids, poses, connections) {
  const trials = json.trials || [];
  const byId = new Map(trials.map((t) => [t.trialId, t]));
  const comparisons = new Map((json.comparisons || []).map((c) => [c.trialId, c]));
  const decisions = json.decisions || [];
  const candidateTrials = decisions.filter((d) => d.status === 'review-candidate').map((d) => byId.get(d.trialId)).filter(Boolean);
  const competingIds = new Set(decisions.flatMap((d) => d.competingTrialIds || []));
  const competingTrials = trials.filter((t) => competingIds.has(t.trialId));
  const improvedTrials = trials.filter((t) => comparisons.get(t.trialId)?.verdict === 'improved' && t.status === 'feasible');
  const pick = (list) => list.find((t) => trialRecovers(t, ids, poses) && trialConnectionsMatch(t, ids, connections));
  const recommended = pick(candidateTrials);
  const inCompeting = recommended ? null : pick(competingTrials);
  const inEvidence = (recommended || inCompeting) ? null : pick(improvedTrials);
  const matched = recommended || inCompeting || inEvidence;
  return {
    exactPositionAndConnectionRecovered: Boolean(matched),
    connectionRecovered: matched ? trialConnectionsMatch(matched, ids, connections) : false,
    expectedConnections: clone(connections),
    source: matched ? (recommended ? 'review-candidate' : inCompeting ? 'competing-evidence' : 'feasible-improved-evidence') : 'none',
    trialId: matched ? matched.trialId : null,
    identityMatched: matched ? ids.every((id) => trialChanges(matched).find((c) => c.partId === id)?.after?.part === poses[id].part) : false,
    recommended: Boolean(recommended),
    competingCount: competingIds.size,
    feasibleImprovedCount: improvedTrials.length,
  };
}

function extractBlockers(json) {
  const rows = [
    ...(json.groups || []).flatMap((g) => (g.blockers || []).map((b) => ({ ...b, scope: 'group', owner: g.groupId }))),
    ...(json.seeds || []).flatMap((s) => (s.blockers || []).map((b) => ({ ...b, scope: 'seed', owner: s.groupId }))),
  ];
  return rows.map((b) => ({
    code: typeof b.code === 'string' ? b.code : String(b.code ?? 'blocker'),
    scope: b.scope, owner: b.owner ?? null, msg: typeof b.msg === 'string' ? b.msg.slice(0, 200) : null,
  }));
}

function extractMetrics(json) {
  const trials = json.trials || [];
  const comparisons = json.comparisons || [];
  const decisions = json.decisions || [];
  const groups = json.groups || [];
  const targets = json.targets || [];
  const blockers = extractBlockers(json);
  const statusCounts = {};
  for (const d of decisions) statusCounts[d.status] = (statusCounts[d.status] || 0) + 1;
  const trialStatus = {};
  for (const t of trials) trialStatus[t.status] = (trialStatus[t.status] || 0) + 1;
  const verdicts = {};
  for (const c of comparisons) verdicts[c.verdict] = (verdicts[c.verdict] || 0) + 1;
  // Decision taxonomy.  `abstentions` follows the metrics doc: every decision that
  // is neither a keep nor a review-candidate, i.e. tie/unrecommended evidence AND
  // protection blocking.  The breakdown keeps the three kinds distinguishable.
  const KEEP = new Set(['keep']);
  const RECOMMENDED = new Set(['review-candidate']);
  const TIE_ABSTENTION = new Set(['ambiguous', 'inconclusive', 'no-candidate', 'insufficient-evidence']);
  // `insufficient` is emitted by the field-frozen run: no candidate survives the
  // declared protection, so it is a protection block rather than a tie abstention.
  const PROTECTION_BLOCK = new Set(['locked', 'blocked', 'insufficient']);
  const classOf = (status) => KEEP.has(status) ? 'keep'
    : RECOMMENDED.has(status) ? 'recommended'
      : TIE_ABSTENTION.has(status) ? 'tie-abstention'
        : PROTECTION_BLOCK.has(status) ? 'protection-blocked' : 'other';
  const decisionsByClass = {};
  for (const d of decisions) {
    const cls = classOf(d.status);
    (decisionsByClass[cls] ||= []).push(d);
  }
  const readableReasons = (rows) => rows.flatMap((d) => {
    const reasons = (d.reasons || []).map((r) => String(r).slice(0, 200));
    return reasons.length ? reasons : [`status=${d.status} 未提供细分原因`];
  });
  const abstentionRows = [...(decisionsByClass['tie-abstention'] || []), ...(decisionsByClass['protection-blocked'] || []), ...(decisionsByClass.other || [])];
  return {
    format: json.format ?? null,
    ok: json.ok === true,
    errorCodes: (json.errors || []).map((e) => e.code),
    registeredViews: (json.views || []).filter((v) => v.status === 'registered').length,
    declaredViews: (json.views || []).length,
    skipped: json.stats?.skipped || {},
    viewDetails: (json.views || []).map((v) => ({ photoId: v.photoId, status: v.status, az: v.pose?.az, reasons: (v.reasons || []).slice(0, 3) })),
    trialBudget: json.stats?.trialBudget ?? null,
    evaluated: json.stats?.stages?.physical?.evaluated ?? trials.length,
    trialStatus,
    trials: trials.length,
    feasible: trials.filter((t) => t.status === 'feasible').length,
    comparisons: comparisons.length,
    verdicts,
    improved: comparisons.filter((c) => c.verdict === 'improved').length,
    decisionStatus: statusCounts,
    decisionClasses: {
      keep: (decisionsByClass.keep || []).length,
      recommended: (decisionsByClass.recommended || []).length,
      'tie-abstention': (decisionsByClass['tie-abstention'] || []).length,
      'protection-blocked': (decisionsByClass['protection-blocked'] || []).length,
      other: (decisionsByClass.other || []).length,
    },
    decisionClassStatuses: Object.fromEntries(
      Object.entries(decisionsByClass).map(([cls, rows]) => [cls, [...new Set(rows.map((d) => d.status))]]),
    ),
    reviewCandidates: decisions.filter((d) => d.status === 'review-candidate').length,
    abstentions: abstentionRows.length,
    abstentionReasons: readableReasons(decisionsByClass['tie-abstention'] || []),
    protectionBlockReasons: readableReasons(decisionsByClass['protection-blocked'] || []),
    abstentionReasonSummary: abstentionRows.map((d) => ({ status: d.status, cls: classOf(d.status),
      reasons: (d.reasons || []).map((r) => String(r).slice(0, 200)) })),
    blockers,
    lockedTargets: targets.filter((t) => t.locked === true).map((t) => t.partId),
    lockedGroups: groups.filter((g) => g.locked === true).map((g) => g.groupId),
    warningCodes: (json.warnings || []).map((w) => w.code),
    actionCodes: (json.actions || []).map((a) => a.code),
    fieldChecks: json.fieldAudit?.checks ? {
      examined: json.fieldAudit.checks.examined,
      blocked: json.fieldAudit.checks.blocked,
      omitted: json.fieldAudit.checks.omitted,
      byField: json.fieldAudit.checks.byField || {},
    } : null,
  };
}

// ---------------------------------------------------------------------------
// Scenario / experiment runner.
// ---------------------------------------------------------------------------
const SCENARIO_SPECS = Object.freeze([
  { id: 'single-unprotected', mode: 'single', kind: 'single', shift: 1, protection: 'none' },
  { id: 'single-locked', mode: 'single', kind: 'single', shift: 1, protection: 'explicit-lock' },
  { id: 'single-correct-baseline', mode: 'single', kind: 'single', shift: 0, protection: 'none' },
  { id: 'group-unprotected', mode: 'group', kind: 'group', shift: 1, protection: 'none' },
  { id: 'group-locked', mode: 'group', kind: 'group', shift: 1, protection: 'explicit-lock' },
  { id: 'group-correct-baseline', mode: 'group', kind: 'group', shift: 0, protection: 'none' },
  { id: 'joint-unprotected', mode: 'joint', kind: 'joint', shift: 1, protection: 'none' },
  { id: 'joint-locked', mode: 'joint', kind: 'joint', shift: 1, protection: 'explicit-lock' },
  { id: 'joint-userfact', mode: 'joint', kind: 'joint', shift: 1, protection: 'user-fact' },
  { id: 'joint-mechanism', mode: 'joint', kind: 'joint', shift: 1, protection: 'mechanism' },
  { id: 'joint-field-frozen', mode: 'joint', kind: 'joint', shift: 1, protection: 'field-frozen' },
  { id: 'joint-correct-baseline', mode: 'joint', kind: 'joint', shift: 0, protection: 'none' },
]);

function cliFor(spec, fx, fieldPath) {
  const common = [fx.modelFile, '--photos', fx.photosFile, '--dir', fx.photosDir, '--mask-dir', fx.masksDir];
  if (spec.mode === 'single') {
    common.push('--part-id', 'target', '--max-trials', '20');
  }
  if (spec.mode === 'group') common.push('--group-id', 'module:tower');
  if (spec.mode === 'joint') common.push('--group-id', 'module:legs');
  if (spec.protection === 'user-fact') common.push('--observations', path.join(path.dirname(fx.modelFile), 'observations.json'));
  if (spec.protection === 'field-frozen') common.push('--field-constraints', fieldPath);
  return [spec.mode === 'single' ? 'suggest-corrections' : spec.mode === 'group' ? 'suggest-group-corrections' : 'suggest-joint-corrections', ...common, '--pretty'];
}

export async function runExperiment({ tmpRoot = os.tmpdir(), specs = SCENARIO_SPECS } = {}) {
  const scenarios = [];
  const scratch = fs.mkdtempSync(path.join(tmpRoot, 'phase40-bench-'));
  try {
    for (const spec of specs) {
      const tmp = path.join(scratch, spec.id);
      fs.mkdirSync(tmp, { recursive: true });
      const prot = {
        locked: spec.protection === 'explicit-lock',
        mechanism: spec.protection === 'mechanism',
      };
      const truth = buildFixture(spec.kind, 0);
      const baseline = buildFixture(spec.kind, spec.shift, prot);
      // Fail closed on an invalid synthetic fixture; never report a broken experiment as a result.
      for (const [label, model] of [['truth', truth], ['baseline', baseline]]) {
        const r = validate(model, catalog, STRICT_OPTS);
        if (!r.ok || r.errors.length || r.warnings.length) {
          throw new Error(`synthetic ${label} fixture invalid for ${spec.id}: ${JSON.stringify(r.errors)}`);
        }
      }
      const fx = await writeFixture(tmp, baseline, truth, spec.protection);
      const fieldPath = spec.protection === 'field-frozen'
        ? fieldFileFor(tmp, fx.modelDigest, frozenBaseEntries()) : null;
      const before = fileHashes(tmp);
      const args = cliFor(spec, fx, fieldPath);
      const started = Date.now();
      const run = runCli(args);
      const elapsedMs = Date.now() - started;
      const after = fileHashes(tmp);
      const inputDigestUnchanged = firstDiff(before, after) === null;
      const json = run.json;
      const j = json || {};
      const metrics = extractMetrics(j);
      const displacement = injectionDisplacement(spec.kind, truth, baseline);
      const recovery = analyzeRecovery(j, targetIdsFor(spec.kind), truthPoses(truth), expectedConnectionsFor(spec.kind));
      const identityProblems = hasNoIdentityAndNoApply(json);
      const denseProblem = hasDense(json);
      const noTempLeak = !run.stdout.includes(tmp) && !run.stdout.includes(tmp.replace(/\\/g, '/'));
      const reportedModelDigest = j.modelSha256 ?? null;
      const record = {
        id: spec.id,
        mode: spec.mode,
        fixture: spec.kind,
        protection: spec.protection,
        injectedKnownOffsetStuds: spec.shift,
        injectedDisplacement: {
          scalarStudShift: spec.shift,
          scalarSemantics: 'fixture-local injection step; its geometric effect is fixture-specific (see method.injection)',
          ...displacement,
        },
        command: args[0],
        result: {
          status: run.status,
          ok: metrics.ok,
          errorCodes: metrics.errorCodes,
          elapsedMs,
        },
        metrics,
        recovery,
        falsePositive: spec.shift === 0
          ? { reviewCandidates: metrics.reviewCandidates, improvedComparisons: metrics.improved, flagged: metrics.reviewCandidates > 0 || metrics.improved > 0 }
          : null,
        integrity: {
          applied: j.applied ?? null,
          identityAccepted: j.identityAccepted ?? null,
          identityProblems,
          denseProblem,
          modelDigestEcho: reportedModelDigest,
          modelDigestMatchesInput: reportedModelDigest === fx.modelDigest,
          inputDigestUnchanged,
          noTempAbsolutePathLeak: noTempLeak,
          fixtureFiles: Object.keys(before).length,
        },
      };
      scenarios.push(record);
    }
    const pairs = [
      ['single', 'single-unprotected', 'single-locked'],
      ['group', 'group-unprotected', 'group-locked'],
      ['joint', 'joint-unprotected', 'joint-locked'],
      ['joint', 'joint-unprotected', 'joint-userfact'],
      ['joint', 'joint-unprotected', 'joint-mechanism'],
      ['joint', 'joint-unprotected', 'joint-field-frozen'],
    ];
    const protectionImpact = pairs.map(([mode, baseId, protectedId]) => {
      const base = scenarios.find((s) => s.id === baseId);
      const prot = scenarios.find((s) => s.id === protectedId);
      const delta = (key) => (prot.metrics[key] ?? 0) - (base.metrics[key] ?? 0);
      return {
        mode,
        baselineScenario: baseId,
        protectedScenario: protectedId,
        protection: prot.protection,
        evaluatedDelta: delta('evaluated'),
        feasibleDelta: delta('feasible'),
        reviewCandidateDelta: delta('reviewCandidates'),
        baselineEvaluated: base.metrics.evaluated,
        protectedEvaluated: prot.metrics.evaluated,
        baselineReviewCandidates: base.metrics.reviewCandidates,
        protectedReviewCandidates: prot.metrics.reviewCandidates,
        protectedDecisionStatus: prot.metrics.decisionStatus,
        protectedLockedTargets: prot.metrics.lockedTargets,
        protectedLockedGroups: prot.metrics.lockedGroups,
        protectedBlockerCodes: [...new Set(prot.metrics.blockers.map((b) => b.code))],
        protectedWarningCodes: prot.metrics.warningCodes,
      };
    });
    const byMode = {};
    for (const mode of ['single', 'group', 'joint']) {
      const s = scenarios.find((x) => x.mode === mode && x.protection === 'none' && x.injectedKnownOffsetStuds === 1);
      byMode[mode] = s ? {
        scenario: s.id,
        exactPositionAndConnectionRecovered: s.recovery.exactPositionAndConnectionRecovered,
        recommended: s.recovery.recommended,
        evaluated: s.metrics.evaluated,
        feasible: s.metrics.feasible,
        improved: s.metrics.improved,
        abstentions: s.metrics.abstentions,
        abstentionReasons: s.metrics.abstentionReasons,
      } : null;
    }
    return {
      format: REPORT_FORMAT,
      experiment: 'synthetic-error-injection',
      synthetic: true,
      caveat: '合成实验：照片/掩膜为独立解析栅格化，模型由生产 builder 生成；不代表真实照片收益。',
      method: {
        fixtureSource: 'production createBuilder + real catalog',
        photoSource: 'independent analytic orthographic raster (front/right/back/left)',
        driver: 'real brickkit CLI (suggest-corrections / suggest-group-corrections / suggest-joint-corrections)',
        injection: {
          scalarParameter: 'studShift',
          scalarSemantics: '夹具局部注入步数，不等于统一的 +z 位移；各夹具的实际几何位移见每个场景的 injectedDisplacement',
          note: '原先报告写作 "one stud along +z"，只适用于 group/joint；single 的 +1 步实际为 at 增量 [-1,0,+1]。',
          observedVectors: {
            single: 'target.at = [2 - studShift, 3, studShift] → 每 +1 步位移 [-1,0,+1] 格',
            group: 't1.snap.stud = 4 + studShift → 每 +1 步位移 [0,0,+1] 格',
            joint: 'legL/legR.snap.stud = 18/34 + studShift → 每 +1 步位移 [0,0,+1] 格',
          },
          zeroShiftMeansCorrectBaseline: true,
        },
        protections: ['explicit-lock', 'user-fact', 'mechanism', 'field-frozen'],
      },
      catalog: { partCount: Object.keys(defs).length, colorCount: Object.keys(catalog.colors).length },
      scenarios,
      byMode,
      protectionImpact,
      limitations: [
        '合成装置与解析掩膜不等同真实拍摄，数字不得解读为真实场景收益。',
        '仅检测位置与连接是否按注入真值恢复；零件身份是否唯一由默认预算的证据决定，不作真实性主张。',
        '弃权/阻断按 CLI 实际 status 分类：keep / review-candidate / tie-abstention（ambiguous 等未推荐并列证据）/ protection-blocked（locked、insufficient 等）；abstentions 为后三者合计，与文档口径一致。',
      ],
    };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export default runExperiment;

// Direct execution: emit the machine-readable JSON report on stdout.
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  runExperiment().then((report) => {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  }).catch((err) => {
    process.stderr.write(`phase40 bench failed: ${err?.stack || err}\n`);
    process.exitCode = 1;
  });
}
