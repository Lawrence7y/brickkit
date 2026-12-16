/**
 * Phase 39 — independent end-to-end field-constraint acceptance.
 *
 * Scope: this self-contained field-constraint acceptance test builds its own analytic
 * orthographic masks, runs the real CLI and real assembly validators, and never
 * reads a precomputed guard/evidence/report. No test is skipped and no model,
 * photo, benchmark or production file is edited.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { mergeCatalogParts, snapPart, validate, recompute } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { resolveJointClosure } from '../src/core/repair/joint-closure.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-field-constraints/1';
const FORMATS = {
  single: 'brickkit-corrections/1',
  group: 'brickkit-group-corrections/1',
  joint: 'brickkit-joint-corrections/1',
};
const FIELDS = ['identity', 'color', 'position', 'orientation', 'connection', 'mechanism'];
const UNION = ['legL', 'legR', 'span', 'tip'];
const SEED = 'module:legs';
const PLATE = 0.4;
const PAD = 0.08;
const W = 224;
const H = 112;
const BG = [245, 245, 245];
const VIEW_DEFS = [
  { id: 'front', az: 0, el: 0 },
  { id: 'right', az: 90, el: 0 },
  { id: 'back', az: 180, el: 0 },
  { id: 'left', az: 270, el: 0 },
];

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const rgbOfHex = (hex) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
const clone = (value) => JSON.parse(JSON.stringify(value));
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
const makeDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));

const catalogColors = readJson('catalog/colors.json').colors;
const catalog = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: catalogColors,
};
const defs = catalog.parts;

function runCli(args, timeout = 300000) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json, sha256: sha256Hex(Buffer.from(res.stdout || '')) };
}

function fileList(dir) {
  const rows = [];
  const walk = (p) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, e.name);
      rows.push(path.relative(dir, full));
      if (e.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return rows.sort();
}

function fileHashes(dir) {
  const out = {};
  for (const rel of fileList(dir)) {
    const full = path.join(dir, rel);
    if (fs.statSync(full).isFile()) out[rel] = sha256Hex(fs.readFileSync(full));
  }
  return out;
}

function filesHashesOf(files) {
  const out = {};
  for (const file of files) out[path.basename(file)] = sha256Hex(fs.readFileSync(file));
  return out;
}

function assertNoBinary(value, label = 'root') {
  if (ArrayBuffer.isView(value) || Buffer.isBuffer(value)) assert.fail(`${label} exposes binary data`);
  if (Array.isArray(value)) { value.forEach((v, i) => assertNoBinary(v, `${label}[${i}]`)); return; }
  if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) assertNoBinary(v, `${label}.${k}`);
}

function assertNoClaims(json) {
  assert.equal(json.applied, 0, 'CLI must not apply corrections');
  assert.equal(json.identityAccepted, false, 'CLI must not accept identity');
}

function assertNoAbsoluteLeak(res, tmp) {
  const normalized = tmp.replace(/\\/g, '/');
  assert.ok(!res.stdout.includes(tmp), 'report must not leak the fixture directory');
  assert.ok(!res.stdout.includes(normalized), 'report must not leak the normalized fixture directory');
}

function strictBaseline(model, label) {
  const report = validate(model, catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `${label}: ${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, [], `${label} strict errors`);
  assert.deepEqual(report.warnings, [], `${label} strict warnings`);
  const replayed = clone(model);
  recompute(replayed, catalog);
  assert.deepEqual(replayed.parts.map((p) => p.at), model.parts.map((p) => p.at), `${label} must not drift`);
}

function boxesOf(model) {
  return model.parts.map((p) => {
    const d = defs[p.part];
    assert.ok(d && Array.isArray(d.size) && Number.isFinite(d.h), `unknown catalog part ${p.part}`);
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

async function makePhotoBuffers(model, az, el, w, h) {
  const raster = analyticRaster(model, az, el, w, h);
  const rawPhoto = Buffer.alloc(w * h * 4);
  const rawMask = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    const item = raster.owner[i] >= 0 ? raster.items[raster.owner[i]] : null;
    const hex = item ? catalogColors[String(item.color)]?.hex : null;
    const rgb = item && hex ? rgbOfHex(hex) : BG;
    rawPhoto[i * 4] = rgb[0]; rawPhoto[i * 4 + 1] = rgb[1]; rawPhoto[i * 4 + 2] = rgb[2]; rawPhoto[i * 4 + 3] = 255;
    const mv = raster.mask[i] ? 255 : 0;
    rawMask[i * 4] = mv; rawMask[i * 4 + 1] = mv; rawMask[i * 4 + 2] = mv; rawMask[i * 4 + 3] = 255;
  }
  const photo = await sharp(rawPhoto, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const mask = await sharp(rawMask, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  return { photo, mask };
}

function buildJoint(studShift = 0, { locked = false, mechanism = false } = {}) {
  const base = { id: 'base', part: '41539', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1, status: 'confirmed' };
  const marker = {
    ...snapPart(base, defs['41539'], 0, { id: 'marker', part: '3039', color: 5, rot: 0, up: '+y' }, defs['3039'], 0),
    step: 2,
  };
  marker.snap = { on: 'base', stud: 0, receptor: 0 };
  const legL = {
    ...snapPart(base, defs['41539'], 18 + studShift, { id: 'legL', part: '3022', color: 4, module: 'legs', rot: 0, up: '+y' }, defs['3022'], 0),
    step: 2,
    ...(locked ? { locked: true } : {}),
  };
  legL.snap = { on: 'base', stud: 18 + studShift, receptor: 0 };
  const legR = {
    ...snapPart(base, defs['41539'], 34 + studShift, { id: 'legR', part: '3022', color: 2, module: 'legs', rot: 0, up: '+y' }, defs['3022'], 0),
    step: 2,
  };
  legR.snap = { on: 'base', stud: 34 + studShift, receptor: 0 };
  const span = {
    ...snapPart(legL, defs['3022'], 0, { id: 'span', part: '3020', color: 14, module: 'bridge', rot: 0, up: '+y' }, defs['3020'], 0),
    step: 3,
  };
  span.snap = { on: 'legL', stud: 0, receptor: 0 };
  const tip = {
    ...snapPart(span, defs['3020'], 5, { id: 'tip', part: '3024', color: 15, module: 'bridge', rot: 0, up: '+y' }, defs['3024'], 0),
    step: 4,
  };
  tip.snap = { on: 'span', stud: 5, receptor: 0 };
  const model = {
    format: 'brickbuild', version: '0.2', meta: { name: 'phase39-e-joint', front: '+z' },
    parts: [base, marker, legL, legR, span, tip],
    modules: [
      { id: 'legs', label: '两支脚', parts: ['legL', 'legR'] },
      { id: 'bridge', label: '桥接与偏置地标', parts: ['span', 'tip'] },
    ],
    steps: [{ n: 1, title: 'base' }, { n: 2, title: 'legs+marker' }, { n: 3, title: 'span' }, { n: 4, title: 'tip' }],
  };
  if (mechanism) {
    model.mechanisms = [{ id: 'hatch', type: 'removable', parts: ['tip'], offset: [0, 3, 0], evidence: ['view_front'] }];
  }
  return model;
}

function buildSingle(studShift = 0, { locked = false } = {}) {
  const base = { id: 'base', part: '41539', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1, status: 'confirmed' };
  const marker = {
    ...snapPart(base, defs['41539'], 0, { id: 'marker', part: '3039', color: 5, rot: 0, up: '+y' }, defs['3039'], 0),
    step: 2,
  };
  marker.snap = { on: 'base', stud: 0, receptor: 0 };
  const target = {
    ...snapPart(base, defs['41539'], 18 + studShift, { id: 'target', part: '3022', color: 4, rot: 0, up: '+y' }, defs['3022'], 0),
    step: 2,
    status: 'inferred',
    ...(locked ? { locked: true } : {}),
  };
  target.snap = { on: 'base', stud: 18 + studShift, receptor: 0 };
  return {
    format: 'brickbuild', version: '0.2', meta: { name: 'phase39-e-single', front: '+z' },
    parts: [base, marker, target],
    steps: [{ n: 1, title: 'base' }, { n: 2, title: 'target' }],
  };
}

async function makeFixture(tmp, { baseline, truth, views = VIEW_DEFS, observations = null } = {}) {
  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(tmp, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];
  for (const v of views) {
    const built = await makePhotoBuffers(v.truth ?? truth, v.az, v.el ?? 0, v.w ?? W, v.h ?? H);
    const photo = v.photo ?? built.photo;
    const mask = v.mask ?? built.mask;
    fs.writeFileSync(path.join(photosDir, `${v.id}.png`), photo);
    fs.writeFileSync(path.join(masksDir, `${v.id}.png`), mask);
    manifest.push({
      id: `view_${v.id}`, file: `${v.id}.png`, kind: 'exterior', azimuth: v.az,
      elevation: v.el ?? 0, roll: 0, width: v.w ?? W, height: v.h ?? H,
      sha256: sha256Hex(photo),
      foregroundMask: { file: `${v.id}.png`, photoSha256: sha256Hex(photo), sha256: sha256Hex(mask), method: 'independent analytic raster', reviewed: true },
    });
  }
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  fs.writeFileSync(modelFile, JSON.stringify(baseline, null, 2));
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  const cli = [modelFile, '--photos', photosFile, '--dir', photosDir, '--mask-dir', masksDir];
  if (observations) {
    const obsFile = path.join(tmp, 'observations.json');
    writeJson(obsFile, observations);
    cli.push('--observations', obsFile);
  }
  return { tmp, modelFile, photosFile, photosDir, masksDir, cli, baseline, truth, modelDigest: sha256Hex(fs.readFileSync(modelFile)) };
}

function entry(partId, confirmed = [], search = []) {
  return { partId, authority: 'user-confirmed', confirmed: [...confirmed], search: [...search] };
}

function fieldPath(tmp, label, entries, digestOverride) {
  const file = path.join(tmp, `fields-${label}.json`);
  const sidecar = { format: FORMAT, modelSha256: digestOverride ?? 'pending', entries };
  const modelFile = path.join(tmp, 'model.brick.json');
  sidecar.modelSha256 = digestOverride ?? sha256Hex(fs.readFileSync(modelFile));
  fs.writeFileSync(file, JSON.stringify(sidecar, null, 2) + '\n', 'utf8');
  return { file, sidecar, sha256: sha256Hex(fs.readFileSync(file)) };
}

function scopedEntries() {
  return [
    entry('base', ['identity', 'color', 'position', 'orientation', 'mechanism'], ['connection']),
    entry('legL', ['identity', 'color'], ['position', 'connection']),
    entry('legR', ['identity', 'color'], ['position', 'connection']),
    entry('span', ['identity', 'color', 'orientation'], ['position']),
    entry('tip', ['identity', 'color', 'orientation'], ['position']),
  ];
}

function movePoses(truth) {
  const out = new Map();
  for (const id of UNION) {
    const p = truth.parts.find((x) => x.id === id);
    assert.ok(p);
    out.set(id, { part: p.part, at: p.at, rot: p.rot ?? 0, up: p.up ?? '+y', snap: p.snap });
  }
  return out;
}

function expectedDeltas() {
  return [
    { partId: 'base', fields: ['connection'] },
    { partId: 'legL', fields: ['connection', 'position'] },
    { partId: 'legR', fields: ['connection', 'position'] },
    { partId: 'span', fields: ['position'] },
    { partId: 'tip', fields: ['position'] },
  ];
}

function winnerRow(json) {
  return json.decisions.filter((d) => d.status === 'review-candidate');
}

function winnerComparison(json, trialId) {
  return json.comparisons.find((c) => c.trialId === trialId);
}

function assertReportShape(json, format, model) {
  assert.equal(json.format, format);
  assert.equal(json.ok, true, JSON.stringify(json.errors));
  assert.deepEqual(json.errors, []);
  assertNoClaims(json);
  assertNoBinary(json);
  if (json.fieldAudit) {
    assert.equal(json.fieldAudit.format, 'brickkit-field-audit/1');
    assert.deepEqual(json.fieldAudit.parts.map((p) => p.partId).sort(), model.parts.map((p) => p.id).sort());
    assert.ok(json.fieldAudit.checks && typeof json.fieldAudit.checks === 'object');
    for (const key of ['examined', 'blocked', 'omitted']) {
      assert.ok(Number.isInteger(json.fieldAudit.checks[key]) && json.fieldAudit.checks[key] >= 0, `checks.${key}`);
    }
    assert.ok(json.fieldAudit.checks.examined >= json.fieldAudit.checks.blocked);
    assert.ok(Array.isArray(json.fieldAudit.checks.examples) && json.fieldAudit.checks.examples.length <= 24);
    assert.ok(json.limitations.some((s) => s.includes('字段约束')));
  }
  for (const trial of json.trials) {
    assert.ok(!json.comparisons.some((c) => c.trialId === trial.trialId) || trial.status === 'feasible',
      'evidence may only reference feasible trials');
  }
}

function assertExactWinner(json, truth) {
  const candidates = winnerRow(json);
  assert.equal(candidates.length, 1, `expected one winner, got ${JSON.stringify(json.decisions.map((d) => [d.groupId, d.status]))}`);
  const decision = candidates[0];
  assert.equal(decision.groupId, SEED);
  const trial = json.trials.find((t) => t.trialId === decision.trialId);
  assert.ok(trial && trial.status === 'feasible');
  assert.deepEqual(trial.memberIds, UNION);
  const want = movePoses(truth);
  for (const change of trial.changes) {
    const expected = want.get(change.partId);
    assert.ok(expected, `unexpected member ${change.partId}`);
    assert.deepEqual(change.after.at, expected.at, `${change.partId} position`);
    assert.equal(change.after.rot, expected.rot, `${change.partId} rotation`);
    assert.equal(change.after.up, expected.up, `${change.partId} orientation`);
    for (const key of ['on', 'stud', 'receptor', 'under']) {
      assert.equal(change.after.snap?.[key], expected.snap?.[key], `${change.partId} snap.${key}`);
    }
  }
  for (const id of ['legL', 'legR']) {
    const before = trial.boundaryPairs.find((p) => p.memberId === id && p.outsideId === 'base');
    assert.ok(before, `${id} boundary pair must be present`);
    assert.ok(before.before.length > 0 && before.after.length > 0);
    assert.notDeepEqual(
      before.before.map((c) => `${c.stud}:${c.receptor}`).sort(),
      before.after.map((c) => `${c.stud}:${c.receptor}`).sort(),
      `${id} external stud must rematch`,
    );
  }
  const comparison = winnerComparison(json, trial.trialId);
  assert.ok(comparison, 'winner must have fresh visual evidence');
  assert.equal(comparison.verdict, 'improved');
  assert.ok(comparison.supportViews >= 2);
  assert.equal(comparison.regressViews, 0);
  assert.ok(comparison.netPixels > 0);
  return { decision, trial, comparison };
}

function normalizeResult(value) {
  const hiddenKeys = new Set(['fieldAudit', 'fieldChecks', 'fieldConstraints', 'fieldDeltas']);
  if (Array.isArray(value)) return value.map(normalizeResult);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    if (hiddenKeys.has(key)) continue;
    if (key === 'warnings' && Array.isArray(raw)) {
      out[key] = raw.filter((w) => w?.code !== 'provenance-notice');
      continue;
    }
    if (key === 'limitations' && Array.isArray(raw)) {
      out[key] = raw.filter((s) => !s.includes('字段约束只限制'));
      continue;
    }
    out[key] = normalizeResult(raw);
  }
  return out;
}

const canonicalHash = (json) => sha256Hex(Buffer.from(JSON.stringify(normalizeResult(json))));

function firstDiff(a, b, at = 'root') {
  if (a === b) return null;
  if (typeof a !== typeof b) return `${at}: types`;
  if (!a || !b || typeof a !== 'object') return `${at}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`;
  if (Array.isArray(a) !== Array.isArray(b)) return `${at}: array shape`;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return `${at}: length ${a.length} != ${b.length}`;
    for (let i = 0; i < a.length; i += 1) {
      const child = firstDiff(a[i], b[i], `${at}[${i}]`);
      if (child) return child;
    }
    return null;
  }
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const key of keys) {
    if (!(key in a) || !(key in b)) return `${at}.${key}: presence`;
    const child = firstDiff(a[key], b[key], `${at}.${key}`);
    if (child) return child;
  }
  return null;
}

// ───────────────────────────── Tests ─────────────────────────────

test('E01 全字段范围：默认 24 下四件联合精确获胜，字段增量与证据计数可复核', async () => {
  const tmp = makeDir('phase39-e01');
  try {
    const truth = buildJoint(0);
    const baseline = buildJoint(1);
    strictBaseline(truth, 'truth');
    strictBaseline(baseline, 'baseline');
    const closure = resolveJointClosure(baseline, SEED);
    assert.equal(closure.ok, true);
    assert.deepEqual(closure.memberIds, UNION);
    assert.deepEqual(closure.blockers, []);

    const fx = await makeFixture(tmp, { baseline, truth });
    const fields = fieldPath(tmp, 'allowed', scopedEntries());
    const before = fileHashes(tmp);
    const plain = runCli(['suggest-joint-corrections', ...fx.cli, '--pretty']);
    assert.equal(plain.status, 0, plain.stdout.slice(0, 4000) + plain.stderr);
    assertReportShape(plain.json, FORMATS.joint, baseline);
    assert.equal(plain.json.stats.trialBudget, 24);

    const scoped = runCli(['suggest-joint-corrections', ...fx.cli, '--field-constraints', fields.file, '--pretty']);
    assert.equal(scoped.status, 0, scoped.stderr);
    assertReportShape(scoped.json, FORMATS.joint, baseline);
    const plainWinner = assertExactWinner(plain.json, truth);
    const scopedWinner = assertExactWinner(scoped.json, truth);
    assert.deepEqual(scopedWinner.trial.changes, plainWinner.trial.changes, 'winner pose must not change under declared scope');
    assert.deepEqual(scopedWinner.trial.fieldDeltas, expectedDeltas(), 'base is the changed second endpoint; internal span/tip contacts stay invariant');

    const checks = scoped.json.fieldAudit.checks;
    assert.equal(scoped.json.stats.stages.physical.evaluated, 16);
    assert.equal(checks.examined, 682);
    assert.equal(checks.blocked, 552);
    assert.deepEqual(checks.byField, { orientation: 2208 });
    assert.ok(checks.examples.some((e) => e.code === 'field-change-forbidden' && e.field === 'orientation'));
    assert.equal(checks.omitted, 2204);
    assert.ok(scoped.json.trials.every((t) => t.kind === 'move'), 'no forbidden orientation trial may be evaluated');
    assert.ok(scoped.json.trials.every((t) => t.status !== 'feasible' || Array.isArray(t.fieldDeltas)));
    assert.deepEqual(
      scoped.json.comparisons.map((c) => c.trialId).sort(),
      [...new Set(scoped.json.trials.filter((t) => t.status === 'feasible').map((t) => t.trialId))].sort(),
      'evidence must contain only feasible trials',
    );

    // The exact winner's independent-view support is preserved byte-for-byte.
    assert.equal(scopedWinner.comparison.verdict, plainWinner.comparison.verdict);
    assert.equal(scopedWinner.comparison.supportViews, plainWinner.comparison.supportViews);
    assert.equal(scopedWinner.comparison.regressViews, plainWinner.comparison.regressViews);
    assert.equal(scopedWinner.comparison.netPixels, plainWinner.comparison.netPixels);
    assert.deepEqual(scopedWinner.comparison.views, plainWinner.comparison.views);
    assert.equal(scoped.json.decisions.length, plain.json.decisions.length);

    // Strict replay of the actual after poses, with nonmembers untouched.
    const replayed = clone(baseline);
    for (const change of scopedWinner.trial.changes) {
      const target = replayed.parts.find((p) => p.id === change.partId);
      for (const key of ['part', 'at', 'rot', 'up', 'snot', 'snap', 'rootAt']) {
        if (key in change.after) target[key] = change.after[key];
        else delete target[key];
      }
    }
    for (const id of ['base', 'marker']) {
      assert.deepEqual(replayed.parts.find((p) => p.id === id), baseline.parts.find((p) => p.id === id));
    }
    strictBaseline(replayed, 'replayed union');
    assert.deepEqual(replayed.parts.map((p) => p.at), truth.parts.map((p) => p.at));

    assert.deepEqual(fileHashes(tmp), before, 'CLI runs must not write back to analytic inputs');
    assertNoAbsoluteLeak(scoped, tmp);

  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E02 静止支撑第二端点：冻结 base.connection 后候选不进入试换与证据', async () => {
  const tmp = makeDir('phase39-e02');
  try {
    const truth = buildJoint(0);
    const fx = await makeFixture(tmp, { baseline: buildJoint(1), truth });
    const entries = [
      entry('base', ['identity', 'color', 'position', 'orientation', 'mechanism', 'connection'], []),
      ...scopedEntries().slice(1),
    ];
    const fields = fieldPath(tmp, 'frozen-base', entries);
    const before = fileHashes(tmp);
    const res = runCli(['suggest-joint-corrections', ...fx.cli, '--field-constraints', fields.file, '--pretty']);
    assert.equal(res.status, 0, res.stderr);
    assertReportShape(res.json, FORMATS.joint, fx.baseline);
    const checks = res.json.fieldAudit.checks;
    assert.equal(checks.examined, 682);
    assert.equal(checks.blocked, 682);
    assert.ok(checks.byField.connection > 0);
    assert.ok(checks.examples.some((e) => e.partId === 'base' && e.field === 'connection'),
      `diagnostic must identify the stationary endpoint: ${JSON.stringify(checks.examples)}`);
    assert.equal(res.json.stats.stages.physical.evaluated, 0);
    assert.equal(res.json.trials.length, 0);
    assert.equal(res.json.comparisons.length, 0);
    assert.equal(winnerRow(res.json).length, 0);
    assert.ok(res.json.warnings.some((w) => w.code === 'field-all-candidates-blocked'), JSON.stringify(res.json.warnings));
    assert.deepEqual(fileHashes(tmp), before);

  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E03 确认、保留与允许三种范围在审计与行为上必须不同', async () => {
  const tmp = makeDir('phase39-e03');
  try {
    const truth = buildJoint(0);
    const fx = await makeFixture(tmp, { baseline: buildJoint(1), truth });
    const common = scopedEntries().slice(2);
    const variants = {
      confirmedOnly: [entry('legL', ['identity', 'color', 'orientation', 'mechanism'], []), ...common],
      heldAll: [entry('legL', FIELDS, []), ...common],
      allowed: scopedEntries(),
    };
    const results = {};
    for (const [label, entries] of Object.entries(variants)) {
      const fields = fieldPath(tmp, label, entries);
      const res = runCli(['suggest-joint-corrections', ...fx.cli, '--field-constraints', fields.file, '--pretty']);
      assert.equal(res.status, 0, res.stdout.slice(0, 3000) + res.stderr);
      assertReportShape(res.json, FORMATS.joint, fx.baseline);
      results[label] = { res, row: res.json.fieldAudit.parts.find((p) => p.partId === 'legL') };
    }
    assert.deepEqual([...results.confirmedOnly.row.confirmed].sort(), ['color', 'identity', 'mechanism', 'orientation']);
    assert.deepEqual(results.confirmedOnly.row.search, []);
    assert.deepEqual([...results.confirmedOnly.row.held].sort(), ['connection', 'position']);
    assert.deepEqual([...results.heldAll.row.confirmed].sort(), [...FIELDS].sort());
    assert.deepEqual(results.heldAll.row.held, []);
    assert.deepEqual([...results.allowed.row.search].sort(), ['connection', 'position']);
    assert.notDeepEqual(results.confirmedOnly.row, results.heldAll.row);
    assert.notDeepEqual(results.confirmedOnly.row, results.allowed.row);
    assert.equal(winnerRow(results.confirmedOnly.res.json).some((d) => d.groupId === SEED), false);
    assert.equal(winnerRow(results.heldAll.res.json).some((d) => d.groupId === SEED), false);
    assert.equal(winnerRow(results.allowed.res.json).some((d) => d.groupId === SEED), true);
    assert.ok(results.confirmedOnly.res.json.fieldAudit.checks.byField.position > 0);
    assert.ok(results.confirmedOnly.res.json.fieldAudit.checks.byField.connection > 0);
    assert.ok(results.allowed.res.json.fieldAudit.checks.blocked > 0);
    assert.ok(results.allowed.res.json.fieldAudit.checks.blocked < results.allowed.res.json.fieldAudit.checks.examined);

  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E04 单件命令：身份替换被拒但真实平移保留；允许身份后才进入试换', async () => {
  const tmp = makeDir('phase39-e04');
  try {
    const truth = buildSingle(0);
    const fx = await makeFixture(tmp, { baseline: buildSingle(1), truth });
    strictBaseline(fx.baseline, 'single baseline');
    const shared = ['--part-id', 'target', '--alternatives', '271', '--pretty'];

    const noIdentity = fieldPath(tmp, 'no-identity', [
      entry('base', ['identity', 'color', 'position', 'orientation', 'mechanism'], ['connection']),
      entry('target', ['identity', 'color', 'orientation', 'mechanism'], ['position', 'connection']),
    ]);
    const withIdentity = fieldPath(tmp, 'with-identity', [
      entry('base', ['identity', 'color', 'position', 'orientation', 'mechanism'], ['connection']),
      entry('target', ['color', 'orientation', 'mechanism'], ['identity', 'position', 'connection']),
    ]);
    const before = fileHashes(tmp);
    const denied = runCli(['suggest-corrections', ...fx.cli, ...shared, '--field-constraints', noIdentity.file]);
    assert.equal(denied.status, 0, denied.stderr);
    assertReportShape(denied.json, FORMATS.single, fx.baseline);
    assert.ok(denied.json.fieldAudit.checks.byField.identity > 0, 'identity candidate must be genuinely blocked');
    assert.ok(denied.json.trials.every((t) => t.before.part === t.after.part), 'no identity substitution may be trialed');
    assert.ok(denied.json.trials.some((t) => t.status === 'feasible' && JSON.stringify(t.before.at) !== JSON.stringify(t.after.at)),
      'a permitted motion must still be feasible');
    assert.ok(denied.json.trials.every((t) => t.status !== 'feasible' || Array.isArray(t.fieldDeltas)));
    for (const trial of denied.json.trials) {
      if (trial.status !== 'feasible') continue;
      const delta = trial.fieldDeltas.find((d) => d.partId === 'target');
      assert.ok(delta && delta.fields.every((f) => f !== 'identity'));
    }
    assertNoAbsoluteLeak(denied, tmp);

    const allowed = runCli(['suggest-corrections', ...fx.cli, ...shared, '--field-constraints', withIdentity.file]);
    assert.equal(allowed.status, 0, allowed.stderr);
    assertReportShape(allowed.json, FORMATS.single, fx.baseline);
    const replacements = allowed.json.trials.filter((t) => t.before.part !== t.after.part);
    assert.ok(replacements.length > 0, 'identity search must reach the physical trial queue');
    assert.ok(replacements.some((t) => t.status === 'feasible' || t.status === 'infeasible'));
    assert.ok(replacements.some((t) => Array.isArray(t.fieldDeltas) && t.fieldDeltas.some((d) => d.partId === 'target' && d.fields.includes('identity')))
      || allowed.json.fieldAudit.checks.examined > denied.json.fieldAudit.checks.examined);
    assert.deepEqual(fileHashes(tmp), before);

  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E05 整组命令与零预算：真实审计、混合阻断、无候选时不伪造推荐', async () => {
  const tmp = makeDir('phase39-e05');
  try {
    const truth = buildJoint(0);
    const fx = await makeFixture(tmp, { baseline: buildJoint(1), truth });
    const entries = [
      entry('base', ['identity', 'color', 'position', 'orientation', 'mechanism'], ['connection']),
      entry('span', ['identity', 'color', 'mechanism'], ['position', 'orientation', 'connection']),
      entry('tip', ['identity', 'color', 'orientation'], ['position', 'connection']),
    ];
    const fields = fieldPath(tmp, 'bridge', entries);
    const zeroFields = fieldPath(tmp, 'bridge-zero', entries);
    const before = fileHashes(tmp);
    const scoped = runCli(['suggest-group-corrections', ...fx.cli, '--group-id', 'module:bridge', '--field-constraints', fields.file, '--pretty']);
    assert.equal(scoped.status, 0, scoped.stderr);
    assertReportShape(scoped.json, FORMATS.group, fx.baseline);
    assert.ok(scoped.json.groups.some((g) => g.groupId === 'module:bridge'));
    assert.ok(scoped.json.fieldAudit.checks.examined > 0);
    assert.ok(scoped.json.fieldAudit.checks.blocked > 0);
    assert.ok(scoped.json.fieldAudit.checks.blocked < scoped.json.fieldAudit.checks.examined);

    const zero = runCli(['suggest-group-corrections', ...fx.cli, '--group-id', 'module:bridge', '--max-trials', '0', '--field-constraints', zeroFields.file, '--pretty']);
    assert.equal(zero.status, 0, zero.stderr);
    assertReportShape(zero.json, FORMATS.group, fx.baseline);
    assert.equal(zero.json.stats.trialBudget, 0);
    assert.equal(zero.json.stats.stages.physical.evaluated, 0);
    assert.equal(zero.json.trials.length, 0);
    assert.equal(zero.json.comparisons.length, 0);
    assert.equal(winnerRow(zero.json).length, 0);
    assert.ok(zero.json.fieldAudit.checks.blocked > 0);
    assert.ok(zero.json.fieldAudit.checks.blocked < zero.json.fieldAudit.checks.examined);
    assert.ok(!zero.json.warnings.some((w) => w.code === 'field-all-candidates-blocked'));
    assert.ok(zero.json.warnings.some((w) => w.code === 'field-permitted-candidates-insufficient'), JSON.stringify(zero.json.warnings));
    assert.deepEqual(fileHashes(tmp), before);

  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E06 硬锁、用户真值锁与机构保护不能借字段声明绕过', async () => {
  const tmp = makeDir('phase39-e06');
  try {
    const truth = buildJoint(0);
    const broad = [
      entry('base', ['identity', 'color', 'position', 'orientation', 'mechanism'], ['connection']),
      entry('legL', ['identity', 'color'], ['position', 'connection']),
      entry('legR', ['identity', 'color'], ['position', 'connection']),
      entry('span', ['identity', 'color', 'orientation'], ['position']),
      entry('tip', ['identity', 'color', 'orientation'], ['position']),
    ];
    const cases = {};
    {
      const sub = path.join(tmp, 'explicit-lock');
      fs.mkdirSync(sub, { recursive: true });
      const fx = await makeFixture(sub, { baseline: buildJoint(1, { locked: true }), truth });
      const fields = fieldPath(sub, 'broad', broad);
      const res = runCli(['suggest-joint-corrections', ...fx.cli, '--field-constraints', fields.file, '--pretty']);
      assert.equal(res.status, 0, res.stderr);
      assertReportShape(res.json, FORMATS.joint, fx.baseline);
      assert.equal(res.json.trials.length, 0);
      assert.equal(res.json.stats.stages.physical.evaluated, 0);
      assert.ok(res.json.groups.some((g) => g.locked === true));
      assert.ok(res.json.fieldAudit.parts.find((p) => p.partId === 'legL').legacyLocks.some((i) => /lock-explicit/.test(i.code)));
      cases.explicitLock = { trials: res.json.trials.length, evaluated: res.json.stats.stages.physical.evaluated };
    }
    {
      const sub = path.join(tmp, 'user-fact');
      fs.mkdirSync(sub, { recursive: true });
      const observations = { lockedFacts: [{ authority: 'user-confirmed', key: 'e06-fact', partIds: ['legL'] }] };
      const fx = await makeFixture(sub, { baseline: buildJoint(1), truth, observations });
      const fields = fieldPath(sub, 'broad', broad);
      const res = runCli(['suggest-joint-corrections', ...fx.cli, '--field-constraints', fields.file, '--pretty']);
      assert.equal(res.status, 0, res.stderr);
      assertReportShape(res.json, FORMATS.joint, fx.baseline);
      assert.equal(res.json.trials.length, 0);
      assert.ok(res.json.seeds.some((s) => (s.blockers || []).some((b) => /legL/.test(JSON.stringify(b)))) || res.json.groups.some((g) => (g.blockers || []).some((b) => /legL/.test(JSON.stringify(b)))));
      assert.ok(res.json.fieldAudit.parts.find((p) => p.partId === 'legL').legacyLocks.some((i) => /lock-facts/.test(i.code)));
      cases.userFact = { trials: res.json.trials.length, evaluated: res.json.stats.stages.physical.evaluated };
    }
    {
      const sub = path.join(tmp, 'mechanism');
      fs.mkdirSync(sub, { recursive: true });
      const fx = await makeFixture(sub, { baseline: buildJoint(1, { mechanism: true }), truth });
      const fields = fieldPath(sub, 'broad', broad);
      const res = runCli(['suggest-joint-corrections', ...fx.cli, '--field-constraints', fields.file, '--pretty']);
      assert.equal(res.status, 0, res.stderr);
      assertReportShape(res.json, FORMATS.joint, fx.baseline);
      assert.equal(res.json.trials.length, 0);
      assert.equal(res.json.comparisons.length, 0);
      const blockers = [...(res.json.groups[0]?.blockers || []), ...(res.json.seeds.find((s) => s.groupId === SEED)?.blockers || [])];
      assert.ok(blockers.some((b) => /mechanism/i.test(b.code)), JSON.stringify(blockers));
      assert.ok(res.json.fieldAudit.parts.find((p) => p.partId === 'tip').legacyLocks.some((i) => /mechanism/.test(i.code)));
      cases.mechanism = { trials: res.json.trials.length, evaluated: res.json.stats.stages.physical.evaluated };
    }

  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E07 冲突声明、过期摘要与非法字段都失败关闭且不写回', async () => {
  const tmp = makeDir('phase39-e07');
  try {
    const fx = await makeFixture(tmp, { baseline: buildJoint(1), truth: buildJoint(0) });
    const cases = [
      ['duplicate', [
        entry('legL', ['identity'], ['position']),
        entry('legL', ['color'], ['connection']),
      ], undefined, 'part-id-duplicate'],
      ['stale', scopedEntries(), '0'.repeat(64), 'digest-mismatch'],
      ['search-color', [entry('legL', [], ['color'])], undefined, 'search-field-unsupported'],
      ['overlap', [entry('legL', ['position'], ['position'])], undefined, 'field-overlap'],
      ['authority', [{ ...entry('legL', [], ['position']), authority: 'algorithm-confirmed' }], undefined, 'authority-invalid'],
      ['extra-key', [{ ...entry('legL', [], ['position']), note: 'trust me' }], undefined, 'entry-keys-invalid'],
    ];
    const prepared = cases.map(([label, entries, digest, code]) => ({
      label, code, fields: fieldPath(tmp, label, entries, digest),
    }));
    const before = fileHashes(tmp);
    const summary = {};
    for (const { label, code, fields } of prepared) {
      const res = runCli(['suggest-joint-corrections', ...fx.cli, '--max-trials', '0', '--field-constraints', fields.file, '--pretty']);
      assert.equal(res.status, 1, `${label}: ${res.stdout} ${res.stderr}`);
      assert.ok(res.json && res.json.ok === false, `${label} must emit structured failure`);
      assert.ok(res.json.errors.some((e) => e.code === code || e.code.endsWith(code)), `${label}: ${JSON.stringify(res.json.errors)}`);
      assert.equal(res.json.trials?.length ?? 0, 0, `${label} must not trial`);
      assert.equal(res.json.fieldAudit, undefined, `${label} must not report a successful audit`);
      summary[label] = { status: res.status, codes: res.json.errors.map((e) => e.code) };
    }
    assert.deepEqual(fileHashes(tmp), before);

  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E08 未列出实例与 entries:[] 审计等价：不新增限制且不改变结果', async () => {
  const tmp = makeDir('phase39-e08');
  try {
    const truth = buildJoint(0);
    const fx = await makeFixture(tmp, { baseline: buildJoint(1), truth });
    strictBaseline(fx.baseline, 'unlisted baseline');
    const empty = fieldPath(tmp, 'empty', []);
    const unlisted = fieldPath(tmp, 'unlisted-marker', [entry('marker', FIELDS, [])]);
    const before = fileHashes(tmp);
    const plain = runCli(['suggest-joint-corrections', ...fx.cli, '--pretty']);
    assert.equal(plain.status, 0, plain.stderr);
    const auditOnly = runCli(['suggest-joint-corrections', ...fx.cli, '--field-constraints', empty.file, '--pretty']);
    assert.equal(auditOnly.status, 0, auditOnly.stderr);
    const markerOnly = runCli(['suggest-joint-corrections', ...fx.cli, '--field-constraints', unlisted.file, '--pretty']);
    assert.equal(markerOnly.status, 0, markerOnly.stderr);

    for (const res of [auditOnly, markerOnly]) {
      assertReportShape(res.json, FORMATS.joint, fx.baseline);
      const diff = firstDiff(normalizeResult(res.json), normalizeResult(plain.json));
      assert.equal(diff, null, `opt-in additions must be the only difference: ${diff}`);
      assertExactWinner(res.json, truth);
      assert.equal(res.json.fieldAudit.checks.blocked, 0);
    }
    assert.equal(auditOnly.json.fieldAudit.parts.length, 6);
    assert.ok(auditOnly.json.fieldAudit.parts.every((p) => p.listed === false));
    assert.equal(auditOnly.json.fieldAudit.stats.listed, 0);
    const markerRow = markerOnly.json.fieldAudit.parts.find((p) => p.partId === 'marker');
    assert.equal(markerRow.listed, true);
    assert.deepEqual(markerRow.search, []);
    assert.deepEqual(markerRow.held, []);
    assert.deepEqual(markerOnly.json.fieldAudit.parts.find((p) => p.partId === 'legL'), auditOnly.json.fieldAudit.parts.find((p) => p.partId === 'legL'));
    assert.deepEqual(fileHashes(tmp), before);

  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E09 三条 CLI 模式的空声明审计等价、摘要绑定与零应用', async () => {
  const tmp = makeDir('phase39-e09');
  try {
    const truth = buildJoint(0);
    const baseline = buildJoint(1);
    strictBaseline(baseline, 'portable baseline');
    const fx = await makeFixture(tmp, { baseline, truth });
    const empty = fieldPath(tmp, 'portable-empty', []);
    const stale = fieldPath(tmp, 'portable-stale', [], '0'.repeat(64));
    assert.equal(empty.sidecar.modelSha256, fx.modelDigest, 'sidecar digest must bind exact model bytes');
    assert.equal(stale.sidecar.modelSha256, '0'.repeat(64), 'negative control must hold a stale digest');
    const before = fileHashes(tmp);

    const modes = [
      { command: 'suggest-corrections', format: FORMATS.single, args: ['--part-id', 'legL'] },
      { command: 'suggest-group-corrections', format: FORMATS.group, args: ['--group-id', SEED] },
      { command: 'suggest-joint-corrections', format: FORMATS.joint, args: [] },
    ];
    for (const mode of modes) {
      const common = [mode.command, ...fx.cli, ...mode.args, '--pretty'];
      const plain = runCli(common);
      assert.equal(plain.status, 0, `${mode.command}: ${plain.stdout.slice(0, 3000)}${plain.stderr}`);
      assertReportShape(plain.json, mode.format, fx.baseline);
      assert.equal(plain.json.modelSha256, fx.modelDigest, `${mode.command} must echo the bound model digest`);
      assert.equal(plain.json.fieldAudit, undefined, `${mode.command} unscoped output must stay legacy-shaped`);
      assertNoAbsoluteLeak(plain, tmp);

      const scoped = runCli([...common, '--field-constraints', empty.file]);
      assert.equal(scoped.status, 0, `${mode.command} audit-only: ${scoped.stdout.slice(0, 3000)}${scoped.stderr}`);
      assertReportShape(scoped.json, mode.format, fx.baseline);
      assert.equal(scoped.json.modelSha256, fx.modelDigest, `${mode.command} audit-only must keep the same binding`);
      assert.equal(scoped.json.fieldAudit.format, 'brickkit-field-audit/1');
      assert.equal(scoped.json.fieldAudit.parts.length, fx.baseline.parts.length);
      assert.equal(scoped.json.fieldAudit.stats.listed, 0);
      assert.ok(scoped.json.fieldAudit.parts.every((p) => p.listed === false));
      assert.equal(scoped.json.fieldAudit.checks.blocked, 0, 'empty entries must not add restrictions');
      assert.deepEqual(scoped.json.fieldAudit.checks.byField, {});
      assert.deepEqual(scoped.json.stats.stages.physical.fieldChecks, scoped.json.fieldAudit.checks);
      assertNoClaims(scoped.json);
      assertNoAbsoluteLeak(scoped, tmp);
      const diff = firstDiff(normalizeResult(scoped.json), normalizeResult(plain.json));
      assert.equal(diff, null, `${mode.command}: audit-only additions must be the only difference: ${diff}`);
      assert.equal(canonicalHash(scoped.json), canonicalHash(plain.json));
      assert.notEqual(scoped.sha256, plain.sha256, `${mode.command}: raw report hash must expose the audit`);

      const rejected = runCli([...common, '--field-constraints', stale.file]);
      assert.equal(rejected.status, 1, `${mode.command} stale digest must fail: ${rejected.stdout}`);
      assert.ok(rejected.json && rejected.json.ok === false);
      assert.ok(rejected.json.errors.some((e) => e.code === 'field-constraints-digest-mismatch'), JSON.stringify(rejected.json.errors));
      assert.equal(rejected.json.fieldAudit, undefined);
      assert.equal(rejected.json.trials?.length ?? 0, 0);
    }
    assert.deepEqual(fileHashes(tmp), before, 'portable CLI runs must not write back to fixtures');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
