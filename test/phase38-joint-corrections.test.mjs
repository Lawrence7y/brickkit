/**
 * Phase 38 Task E — independent end-to-end joint-correction acceptance.
 *
 * Self-contained analytic orthographic camera rasterization (no production projection import).
 * Fixture: broad stationary base + stationary external landmark + two independent legs in
 * module:legs + a bridge plate and an offset tip in module:bridge.  The complete rigid union
 * is displaced on the base; Phase 37 can only offer a partial (wrong) module:bridge candidate,
 * while Phase 38 must produce the unique *exact* full-union winner at the default budget.
 * No implementation edits, no private data, no auto-apply, no skipping.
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
import { rankGroupCorrections } from '../src/core/repair/group-plan.js';
import { trialJointCorrections } from '../src/core/repair/joint-trials.js';
import { resolveJointClosure } from '../src/core/repair/joint-closure.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT_JOINT = 'brickkit-joint-corrections/1';
const FORMAT_GROUP = 'brickkit-group-corrections/1';
const PLATE = 0.4;
const PAD = 0.08;
const W = 224;
const H = 112;
const BG = [245, 245, 245];

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const rgbOfHex = (hex) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const catalogColors = readJson('catalog/colors.json').colors;
const catalog = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: catalogColors,
};
const defs = catalog.parts;

const BASE_PART = '41539';       // 8x8 plate, wide stationary base
const MARKER_PART = '3039';      // 2x2 slope, external stationary registration landmark
const LEG_PART = '3022';         // 2x2 plate, independent leg
const SPAN_PART = '3020';        // 2x4 plate, bridge spanning both legs
const TIP_PART = '3024';         // 1x1 plate, offset landmark on the bridge
const UNION = ['legL', 'legR', 'span', 'tip'];
const SEED = 'module:legs';

/**
 * Build the controlled cross-component fixture.  studShift moves the whole rigid union along
 * +z relative to the analytically photographed truth while leaving base and marker fixed.
 */
function buildJoint(studShift = 0, { locked = false, mechanism = false } = {}) {
  const base = { id: 'base', part: BASE_PART, color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1, status: 'confirmed' };
  const marker = {
    ...snapPart(base, defs[BASE_PART], 0, { id: 'marker', part: MARKER_PART, color: 5, rot: 0, up: '+y' }, defs[MARKER_PART], 0),
    step: 2,
  };
  marker.snap = { on: 'base', stud: 0, receptor: 0 };
  const legL = {
    ...snapPart(base, defs[BASE_PART], 18 + studShift, { id: 'legL', part: LEG_PART, color: 4, module: 'legs', rot: 0, up: '+y' }, defs[LEG_PART], 0),
    step: 2,
    ...(locked ? { locked: true } : {}),
  };
  legL.snap = { on: 'base', stud: 18 + studShift, receptor: 0 };
  const legR = {
    ...snapPart(base, defs[BASE_PART], 34 + studShift, { id: 'legR', part: LEG_PART, color: 2, module: 'legs', rot: 0, up: '+y' }, defs[LEG_PART], 0),
    step: 2,
  };
  legR.snap = { on: 'base', stud: 34 + studShift, receptor: 0 };
  const span = {
    ...snapPart(legL, defs[LEG_PART], 0, { id: 'span', part: SPAN_PART, color: 14, module: 'bridge', rot: 0, up: '+y' }, defs[SPAN_PART], 0),
    step: 3,
  };
  span.snap = { on: 'legL', stud: 0, receptor: 0 };
  const tip = {
    ...snapPart(span, defs[SPAN_PART], 5, { id: 'tip', part: TIP_PART, color: 15, module: 'bridge', rot: 0, up: '+y' }, defs[TIP_PART], 0),
    step: 4,
  };
  tip.snap = { on: 'span', stud: 5, receptor: 0 };
  const model = {
    format: 'brickbuild', version: '0.2', meta: { name: 'phase38-e-joint', front: '+z' },
    parts: [base, marker, legL, legR, span, tip],
    modules: [
      { id: 'legs', label: '两支脚', parts: ['legL', 'legR'] },
      { id: 'bridge', label: '桥接与偏置地标', parts: ['span', 'tip'] },
    ],
    steps: [{ n: 1, title: 'base' }, { n: 2, title: 'legs+marker' }, { n: 3, title: 'span' }, { n: 4, title: 'tip' }],
  };
  if (mechanism) {
    model.mechanisms = [{ id: 'hatch', type: 'removable', parts: ['tip'], offset: [0, 3, 0], evidence: ['p1'] }];
  }
  return model;
}

/* Independent analytic orthographic camera — same box framing idea as Phase37 acceptance, not imported from production. */
function boxesOf(model) {
  return model.parts.map((p) => {
    const d = defs[p.part];
    assert.ok(d && Array.isArray(d.size) && Number.isFinite(d.h), `fixture part ${p.part} must exist in catalog data`);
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
    const hex = item ? catalogColors[String(item.color)]?.hex : null;
    const rgb = item && hex ? rgbOfHex(hex) : BG;
    rawPhoto[i * 4] = rgb[0]; rawPhoto[i * 4 + 1] = rgb[1]; rawPhoto[i * 4 + 2] = rgb[2]; rawPhoto[i * 4 + 3] = 255;
    const mv = raster.mask[i] ? 255 : 0;
    rawMask[i * 4] = mv; rawMask[i * 4 + 1] = mv; rawMask[i * 4 + 2] = mv; rawMask[i * 4 + 3] = 255;
  }
  const photo = await sharp(rawPhoto, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const mask = await sharp(rawMask, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  return { photo, mask, raster };
}

function fileList(dir) {
  const out = [];
  const walk = (p) => {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      out.push(path.relative(dir, full));
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out.sort();
}

function allFilesSha(dir) {
  const out = {};
  for (const rel of fileList(dir)) {
    const full = path.join(dir, rel);
    if (fs.statSync(full).isFile()) out[rel] = sha256Hex(fs.readFileSync(full));
  }
  return out;
}

async function makeFixture(tmp, {
  baseline = buildJoint(1),
  truth = buildJoint(0),
  views = [
    { id: 'front', az: 0, el: 0 },
    { id: 'right', az: 90, el: 0 },
    { id: 'back', az: 180, el: 0 },
    { id: 'left', az: 270, el: 0 },
  ],
  observations = null,
} = {}) {
  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(tmp, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];
  const buffers = {};
  for (const v of views) {
    const built = await makePhotoBuffers(v.truth ?? truth, v.az, v.el ?? 0, v.w ?? W, v.h ?? H);
    const photo = v.photo ?? built.photo;
    const mask = v.mask ?? built.mask;
    fs.writeFileSync(path.join(photosDir, `${v.id}.png`), photo);
    fs.writeFileSync(path.join(masksDir, `${v.id}.png`), mask);
    buffers[v.id] = { photo, mask };
    manifest.push({
      id: `view_${v.id}`, file: `${v.id}.png`, kind: v.kind ?? 'exterior', azimuth: v.az,
      elevation: v.el ?? 0, roll: 0, width: v.w ?? W, height: v.h ?? H,
      sha256: sha256Hex(photo),
      foregroundMask: { file: `${v.id}.png`, photoSha256: sha256Hex(photo), sha256: sha256Hex(mask), method: 'independent analytic raster', reviewed: true },
    });
  }
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  fs.writeFileSync(modelFile, JSON.stringify(baseline, null, 2));
  fs.writeFileSync(photosFile, JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos: manifest }, null, 2));
  const cli = ['suggest-joint-corrections', modelFile, '--photos', photosFile, '--dir', photosDir, '--mask-dir', masksDir];
  if (observations) {
    const obsFile = path.join(tmp, 'observations.json');
    fs.writeFileSync(obsFile, JSON.stringify(observations, null, 2));
    cli.push('--observations', obsFile);
  }
  return { modelFile, photosFile, photosDir, masksDir, buffers, cli, baseline, truth };
}

function runCli(args, cmd = CLI) {
  const res = spawnSync(process.execPath, [cmd, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function assertNoDense(value, label = 'root') {
  if (ArrayBuffer.isView(value) || Buffer.isBuffer(value)) assert.fail(`${label} must not expose binary buffers`);
  if (Array.isArray(value)) { value.forEach((v, i) => assertNoDense(v, `${label}[${i}]`)); return; }
  if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) assertNoDense(v, `${label}.${k}`);
}

function assertNoIdentity(value, label = 'root') {
  if (!value || typeof value !== 'object') return;
  if ('identityAccepted' in value) assert.equal(value.identityAccepted, false, `${label} identityAccepted must be false`);
  if (Array.isArray(value)) { value.forEach((v, i) => assertNoIdentity(v, `${label}[${i}]`)); return; }
  for (const [k, v] of Object.entries(value)) assertNoIdentity(v, `${label}.${k}`);
}

function assertJointReportShape(json) {
  assert.equal(json.format, FORMAT_JOINT);
  assert.equal(json.applied, 0);
  assert.equal(json.identityAccepted, false);
  const seedIds = json.seeds.map((s) => s.groupId);
  assert.equal(new Set(seedIds).size, seedIds.length, 'seed groupId unique');
  for (const seed of json.seeds) {
    assert.ok(seed.closureGroupId === null || json.groups.some((g) => g.groupId === seed.closureGroupId), 'seed closure reference must resolve');
    assert.deepEqual(seed.memberIds, [...new Set(seed.memberIds)].sort());
  }
  const groupIds = json.groups.map((g) => g.groupId);
  assert.equal(new Set(groupIds).size, groupIds.length, 'groupId unique');
  for (const group of json.groups) {
    assert.ok(Array.isArray(group.memberIds) && group.memberIds.length >= 2);
    assert.deepEqual(group.memberIds, [...new Set(group.memberIds)].sort());
    assert.ok(Array.isArray(group.seedMemberIds));
    assert.ok(Array.isArray(group.addedMemberIds));
  }
  const trialIds = json.trials.map((t) => t.trialId);
  assert.equal(new Set(trialIds).size, trialIds.length, 'trialId unique');
  for (const trial of json.trials) {
    assert.ok(groupIds.includes(trial.groupId));
    assert.deepEqual(trial.memberIds, [...new Set(trial.memberIds)].sort());
    assert.equal(trial.changes.length, trial.memberIds.length);
    assert.deepEqual(trial.changes.map((c) => c.partId).sort(), [...trial.memberIds].sort());
    assert.equal(trial.identityAccepted, false);
    if (trial.status === 'feasible') assert.ok(Array.isArray(trial.boundaryPairs) && trial.boundaryPairs.length > 0, 'feasible joint trial must have boundaryPairs');
  }
  const feasible = new Set(json.trials.filter((t) => t.status === 'feasible').map((t) => t.trialId));
  assert.deepEqual(json.comparisons.map((c) => c.trialId).sort(), [...feasible].sort());
  assert.deepEqual(json.decisions.map((d) => d.groupId).sort(), [...groupIds].sort());
  for (const decision of json.decisions) {
    assert.equal(decision.identityAccepted, false);
    if (decision.status === 'review-candidate') assert.ok(feasible.has(decision.trialId));
  }
  for (const action of json.actions) assert.ok(groupIds.includes(action.groupId));
}

function strictBaseline(model, label) {
  const report = validate(model, catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `${label} must pass strict assembly: ${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, [], `${label} must have no strict errors`);
  assert.deepEqual(report.warnings, [], `${label} must have no strict warnings`);
  const replayed = JSON.parse(JSON.stringify(model));
  recompute(replayed, catalog);
  assert.deepEqual(replayed.parts.map((p) => p.at), model.parts.map((p) => p.at), `${label} must not drift on recompute`);
}

function expectedUnionPoses(truth) {
  const out = new Map();
  for (const id of UNION) {
    const p = truth.parts.find((x) => x.id === id);
    assert.ok(p);
    out.set(id, { part: p.part, at: p.at, rot: p.rot ?? 0, up: p.up ?? '+y', snap: p.snap });
  }
  return out;
}


// ───────────────────────────── Tests ─────────────────────────────

test('E01 Phase38 real CLI: cross-component union has the unique exact end-to-end winner at default 24', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase38-e-e01-'));
  try {
    const truth = buildJoint(0);
    const baseline = buildJoint(1);
    strictBaseline(truth, 'truth');
    strictBaseline(baseline, 'baseline');
    const closure = resolveJointClosure(baseline, SEED);
    assert.equal(closure.ok, true);
    assert.deepEqual(closure.seedMemberIds, ['legL', 'legR']);
    assert.deepEqual(closure.addedMemberIds, ['span', 'tip']);
    assert.deepEqual(closure.memberIds, UNION);
    assert.deepEqual(closure.componentIds, ['module:bridge', 'module:legs']);
    assert.equal(closure.expanded, true);
    assert.deepEqual(closure.blockers, []);

    const fx = await makeFixture(tmp, { baseline, truth });
    const before = allFilesSha(tmp);
    const beforeFiles = fileList(tmp);
    const res = runCli([...fx.cli, '--pretty']);
    assert.equal(res.status, 0, res.stdout.slice(0, 600) + res.stderr);
    const j = res.json;
    assert.ok(j, 'CLI must emit JSON');
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    assert.deepEqual(j.errors, []);
    assertJointReportShape(j);
    assertNoDense(j);
    assertNoIdentity(j);
    assert.ok(!res.stdout.includes(tmp), 'report must not leak temporary absolute paths');

    const registered = j.views.filter((v) => v.status === 'registered');
    assert.equal(registered.length, 4, 'four independent analytic views must register');
    assert.equal(new Set(registered.map((v) => v.sha256)).size, 4);

    assert.equal(j.stats.trialBudget, 24);
    assert.ok(j.stats.stages.physical.evaluated > 0 && j.stats.stages.physical.evaluated <= 24);
    assert.ok(j.stats.seeds.reported >= 4);
    assert.equal(j.stats.seeds.byBaselineCode.null >= 1, true, 'expanded natural seed must have null Phase37 baseline code');

    const seed = j.seeds.find((s) => s.groupId === SEED);
    assert.ok(seed, 'natural seed row must be preserved');
    assert.equal(seed.groupId, SEED);
    assert.equal(seed.expanded, true);
    assert.deepEqual(seed.memberIds, ['legL', 'legR']);
    assert.ok(seed.closureGroupId && j.groups.some((g) => g.groupId === seed.closureGroupId));

    const group = j.groups.find((g) => g.groupId === SEED);
    assert.ok(group, 'expanded union group must be reported');
    assert.deepEqual(group.memberIds, UNION);
    assert.deepEqual(group.seedMemberIds, ['legL', 'legR']);
    assert.deepEqual(group.addedMemberIds, ['span', 'tip']);

    // Exact winner check without reusing implementation transforms.
    const candidates = j.decisions.filter((d) => d.status === 'review-candidate');
    assert.equal(candidates.length, 1, `expected one winner, got ${JSON.stringify(j.decisions.map((d) => [d.groupId, d.status]))}`);
    const cand = candidates[0];
    assert.equal(cand.groupId, SEED);
    const trial = j.trials.find((t) => t.trialId === cand.trialId);
    assert.ok(trial && trial.status === 'feasible');
    assert.deepEqual(trial.memberIds, UNION);
    const want = expectedUnionPoses(truth);
    for (const change of trial.changes) {
      const w = want.get(change.partId);
      assert.ok(w, `unexpected member ${change.partId}`);
      assert.deepEqual(change.after.at, w.at, `${change.partId} position must exactly match truth`);
      assert.equal(change.after.rot, w.rot, `${change.partId} rotation must exactly match truth`);
      assert.equal(change.after.up, w.up, `${change.partId} orientation must exactly match truth`);
      for (const snapKey of ['on', 'stud', 'receptor', 'under']) {
        assert.equal(change.after.snap[snapKey], w.snap[snapKey], `${change.partId} snap.${snapKey} must exactly match truth`);
      }
    }
    assert.ok(trial.reasons.some((r) => /recompute-verified/.test(r)));
    assert.ok(trial.reasons.some((r) => /internal-rigid-preserved|internal-connectors-preserved|rigid/.test(r)));

    // Multi-point boundary rematch + internal continuity.
    for (const id of ['legL', 'legR']) {
      const bp = trial.boundaryPairs.find((x) => x.memberId === id && x.outsideId === 'base');
      assert.ok(bp, `boundary ${id}->base required`);
      assert.equal(bp.before.length, 4);
      assert.equal(bp.after.length, 4);
      const beforeKeys = bp.before.map((c) => `${c.stud}:${c.receptor}`).sort();
      const afterKeys = bp.after.map((c) => `${c.stud}:${c.receptor}`).sort();
      assert.notDeepEqual(afterKeys, beforeKeys, `${id} contacts must rematch`);
    }
    const spanChange = trial.changes.find((c) => c.partId === 'span');
    const tipChange = trial.changes.find((c) => c.partId === 'tip');
    assert.equal(spanChange.after.snap.on, 'legL');
    assert.equal(spanChange.after.snap.stud, spanChange.before.snap.stud);
    assert.equal(tipChange.after.snap.on, 'span');
    assert.equal(tipChange.after.snap.stud, tipChange.before.snap.stud);

    // Strict replay: spread complete poses only onto union members; nonmembers must remain byte-identical.
    const replayed = JSON.parse(JSON.stringify(baseline));
    for (const change of trial.changes) {
      const target = replayed.parts.find((p) => p.id === change.partId);
      assert.ok(target);
      for (const key of ['part', 'at', 'rot', 'up', 'snot', 'snap', 'rootAt']) {
        if (key in change.after) target[key] = change.after[key];
        else delete target[key];
      }
    }
    for (const id of ['base', 'marker']) {
      assert.deepEqual(replayed.parts.find((p) => p.id === id), baseline.parts.find((p) => p.id === id), `${id} must not change`);
    }
    strictBaseline(replayed, 'replayed union');
    assert.deepEqual(replayed.parts.map((p) => p.at), truth.parts.map((p) => p.at), 'replayed geometry must exactly match truth');

    const comp = j.comparisons.find((c) => c.trialId === cand.trialId);
    assert.ok(comp);
    assert.equal(comp.verdict, 'improved');
    assert.ok(comp.supportViews >= 2);
    assert.equal(comp.regressViews, 0);
    assert.ok(comp.netPixels > 0);
    const action = j.actions.find((a) => /review-candidate/.test(a.code) && a.groupId === SEED);
    assert.ok(action, `manual review action required, got ${JSON.stringify(j.actions)}`);
    assert.equal(action.trialId, cand.trialId);
    assert.ok(!/apply|confirm|accept/i.test(action.code), 'must not auto-apply');

    assert.deepEqual(allFilesSha(tmp), before, 'inputs must not be modified');
    assert.deepEqual(fileList(tmp), beforeFiles, 'no intermediate files written');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E02 same inputs: Phase37 only partial bridge candidate, Phase38 exact union winner', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase38-e-e02-'));
  try {
    const truth = buildJoint(0);
    const baseline = buildJoint(1);
    const fx = await makeFixture(tmp, { baseline, truth });
    const before = allFilesSha(tmp);
    const shared = fx.cli.slice();

    const p37 = runCli(['suggest-group-corrections', ...shared.slice(1), '--pretty']);
    assert.equal(p37.status, 0, p37.stderr);
    assert.equal(p37.json.format, FORMAT_GROUP);
    assert.equal(p37.json.ok, true, JSON.stringify(p37.json.errors));
    const p37Cands = p37.json.decisions.filter((d) => d.status === 'review-candidate');
    // Phase 37 can only offer the partial module:bridge (span+tip) candidate. That candidate is
    // wrong: it leaves both legs at the displaced baseline studs, so it cannot solve the case.
    assert.ok(p37Cands.length >= 1, 'Phase37 may offer a tempting partial candidate');
    for (const d of p37Cands) {
      assert.equal(d.groupId, 'module:bridge', 'Phase37 candidate must be the partial bridge, never the union');
      const trial = p37.json.trials.find((t) => t.trialId === d.trialId);
      assert.ok(trial && trial.status === 'feasible');
      assert.deepEqual(trial.memberIds, ['span', 'tip']);
      for (const id of ['legL', 'legR']) {
        const moved = trial.changes.find((c) => c.partId === id);
        assert.equal(moved, undefined, `${id} must remain at the wrong baseline position`);
      }
    }
    const p37Bridge = p37.json.groups.find((g) => g.groupId === 'module:bridge');
    assert.ok(p37Bridge);
    assert.deepEqual(p37Bridge.memberIds, ['span', 'tip']);
    const legsGroup = p37.json.groups.find((g) => g.groupId === SEED);
    assert.ok(legsGroup);
    assert.equal(legsGroup.selected !== true, true, 'Phase37 cannot select nonrigid module:legs');

    const p38 = runCli([...shared, '--pretty']);
    assert.equal(p38.status, 0, p38.stderr);
    const cands = p38.json.decisions.filter((d) => d.status === 'review-candidate');
    assert.equal(cands.length, 1);
    assert.equal(cands[0].groupId, SEED);
    const trial = p38.json.trials.find((t) => t.trialId === cands[0].trialId);
    const want = expectedUnionPoses(truth);
    assert.equal(trial.memberIds.length, 4);
    for (const c of trial.changes) assert.deepEqual(c.after.at, want.get(c.partId).at);
    assert.deepEqual(allFilesSha(tmp), before, 'both CLIs must remain read-only');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E03 unchanged baseline: no false-positive joint candidate', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase38-e-e03-'));
  try {
    const correct = buildJoint(0);
    const fx = await makeFixture(tmp, { baseline: correct, truth: correct });
    const res = runCli([...fx.cli, '--pretty']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.ok, true, JSON.stringify(res.json.errors));
    assert.equal(res.json.decisions.filter((d) => d.status === 'review-candidate').length, 0);
    assert.equal(res.json.actions.filter((a) => /review-candidate/.test(a.code)).length, 0);
    assertNoIdentity(res.json);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E04 explicit user lock: expanded union is locked, never trialed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase38-e-e04-'));
  try {
    const truth = buildJoint(0);
    const baseline = buildJoint(1, { locked: true });
    const fx = await makeFixture(tmp, { baseline, truth });
    const res = runCli([...fx.cli, '--group-id', SEED, '--pretty']);
    assert.equal(res.status, 0, res.stderr);
    const j = res.json;
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    assert.deepEqual(j.groups.map((g) => g.groupId), [SEED]);
    assert.equal(j.groups[0].locked, true);
    assert.equal(j.trials.length, 0, 'locked union must not be trialed');
    assert.equal(j.decisions[0].status, 'locked');
    assert.equal(j.decisions[0].trialId, null);
    assertNoIdentity(j);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E05 mechanism member: closure blocked and no trial may be authored', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase38-e-e05-'));
  try {
    const truth = buildJoint(0);
    const baseline = buildJoint(1, { mechanism: true });
    const fx = await makeFixture(tmp, { baseline, truth });
    const res = runCli([...fx.cli, '--group-id', SEED, '--pretty']);
    assert.equal(res.status, 0, res.stderr);
    const j = res.json;
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    assert.equal(j.trials.length, 0, 'mechanism-intersecting union must never be trialed');
    assert.equal(j.comparisons.length, 0);
    assert.equal(j.decisions.filter((d) => d.status === 'review-candidate').length, 0);
    const allBlockers = [...(j.groups[0]?.blockers || []), ...(j.seeds.find((s) => s.groupId === SEED)?.blockers || [])];
    assert.ok(allBlockers.some((b) => /mechanism/i.test(b.code)), `expected structured mechanism blocker, got ${JSON.stringify(allBlockers)}`);
    assertNoIdentity(j);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E06 forged subset / unknown id: fail closed without authorizing trials', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase38-e-e06-'));
  try {
    const baseline = buildJoint(1);
    // Arbitrary subset request to pure trial API must be rejected (no caller-defined membership).
    const forged = trialJointCorrections(baseline, catalog, [{
      groupId: SEED, source: 'module', memberIds: ['legL', 'legR', 'span'],
      seedMemberIds: ['legL', 'legR'], expanded: true, blockers: [],
    }], { maxTrials: 24 });
    assert.equal(forged.ok, false);
    assert.ok(forged.errors.some((e) => /member|closure|forged|incomplete/i.test(e.code)), JSON.stringify(forged.errors));
    assert.equal(forged.trials.length, 0);

    const fx = await makeFixture(tmp, { baseline, truth: buildJoint(0) });
    const unknown = runCli([...fx.cli, '--group-id', 'module:does-not-exist']);
    assert.equal(unknown.status, 1);
    assert.equal(unknown.json.ok, false);
    assert.ok(unknown.json.errors.some((e) => /group-id|unknown/i.test(e.code)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E07 zero budget: honest empty advice, no trials', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase38-e-e07-'));
  try {
    const fx = await makeFixture(tmp);
    const res = runCli([...fx.cli, '--max-trials', '0', '--pretty']);
    assert.equal(res.status, 0, res.stderr);
    const j = res.json;
    assert.equal(j.ok, true);
    assert.equal(j.stats.trialBudget, 0);
    assert.equal(j.stats.stages.physical.evaluated, 0);
    assert.equal(j.trials.length, 0);
    assert.equal(j.comparisons.length, 0);
    assert.equal(j.decisions.filter((d) => d.status === 'review-candidate').length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E08 duplicate views + contradictory rank evidence: no deceptive promotion', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase38-e-e08-'));
  try {
    const truth = buildJoint(0);
    const baseline = buildJoint(1);
    const first = await makePhotoBuffers(truth, 0, 0, W, H);
    const fx = await makeFixture(tmp, {
      baseline, truth,
      views: [
        { id: 'front', az: 0 },
        { id: 'copy', az: 0, photo: first.photo, mask: first.mask },
        { id: 'right', az: 90 },
        { id: 'back', az: 180 },
        { id: 'left', az: 270 },
      ],
    });
    const res = runCli([...fx.cli, '--pretty']);
    assert.equal(res.status, 0, res.stderr);
    const j = res.json;
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    assert.ok(j.stats.skipped?.['duplicate-sha256'] >= 1, 'duplicate bytes must be deduplicated');
    const registered = j.views.filter((v) => v.status === 'registered');
    assert.equal(registered.length, 4, 'duplicate bytes must not count as an independent view');
    assert.equal(new Set(registered.map((v) => v.sha256)).size, 4);
    assertNoIdentity(j);

    // Contradictory evidence at rank layer (reusing unmodified Phase37 ranker) must not nominate.
    const plan = {
      ok: true, errors: [], warnings: [],
      groups: [{ groupId: SEED, source: 'module', memberIds: UNION, locked: false, selected: true, reasons: [] }],
      requests: [{ groupId: SEED, source: 'module', memberIds: UNION, locked: false, selected: true, reasons: [] }],
    };
    const trial = {
      trialId: 'contradictory', groupId: SEED, memberIds: UNION, kind: 'move',
      changes: UNION.map((id) => ({ partId: id, before: { part: '3022', at: [0, 1, 0], rot: 0, up: '+y' }, after: { part: '3022', at: [0, 1, 1], rot: 0, up: '+y' } })),
      anchor: { parentId: 'base', partId: 'legL', stud: 18, receptor: 0 }, rotation: 0,
      status: 'feasible', reasons: [], boundaryPairs: [], identityAccepted: false,
    };
    const comparison = {
      trialId: 'contradictory', groupId: SEED, memberIds: UNION, verdict: 'inconclusive',
      supportViews: 1, regressViews: 1, netPixels: 100, reasons: ['view-regression'], identityAccepted: false,
      views: [
        { photoId: 'a', sha256: 'a'.repeat(64), independenceGroup: 1, verdict: 'support', gainedPixels: 300, lostPixels: 0, beforeError: 300, afterError: 0 },
        { photoId: 'b', sha256: 'b'.repeat(64), independenceGroup: 2, verdict: 'regression', gainedPixels: 0, lostPixels: 200, beforeError: 0, afterError: 200 },
      ],
    };
    const ranked = rankGroupCorrections(plan, { ok: true, errors: [], warnings: [], trials: [trial] }, { ok: true, errors: [], warnings: [], comparisons: [comparison] });
    assert.equal(ranked.ok, true);
    const d = ranked.decisions.find((x) => x.groupId === SEED);
    assert.notEqual(d.status, 'review-candidate');
    assert.ok(d.trialId === null || d.trialId === undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E09 unobservable equivalent poses: tied evidence abstains', () => {
  // Direct rank-layer injection of equivalent improvements (unobservable depth) must not pick one by luck.
  const plan = {
    ok: true, errors: [], warnings: [],
    groups: [{ groupId: SEED, source: 'module', memberIds: UNION, locked: false, selected: true, reasons: [] }],
    requests: [{ groupId: SEED, source: 'module', memberIds: UNION, locked: false, selected: true, reasons: [] }],
  };
  const mkTrial = (id, at) => ({
    trialId: id, groupId: SEED, memberIds: UNION, kind: 'move',
    changes: UNION.map((partId) => ({ partId, before: { part: '3022', at: [0, 1, 0], rot: 0, up: '+y' }, after: { part: '3022', at, rot: 0, up: '+y' } })),
    anchor: { parentId: 'base', partId: 'legL', stud: 18, receptor: 0 }, rotation: 0,
    status: 'feasible', reasons: [], boundaryPairs: [], identityAccepted: false,
  });
  const mkComp = (id, net) => ({
    trialId: id, groupId: SEED, memberIds: UNION, verdict: 'improved',
    supportViews: 2, regressViews: 0, netPixels: net, reasons: [], identityAccepted: false,
    views: [
      { photoId: 'a', sha256: 'a'.repeat(64), independenceGroup: 1, verdict: 'support', gainedPixels: net / 2, lostPixels: 0, beforeError: net / 2, afterError: 0 },
      { photoId: 'b', sha256: 'b'.repeat(64), independenceGroup: 2, verdict: 'support', gainedPixels: net / 2, lostPixels: 0, beforeError: net / 2, afterError: 0 },
    ],
  });
  const physical = { ok: true, errors: [], warnings: [], trials: [mkTrial('eq-a', [2, 1, 2]), mkTrial('eq-b', [2, 1, 2]), mkTrial('weak', [3, 1, 2])] };
  const visual = { ok: true, errors: [], warnings: [], comparisons: [mkComp('eq-a', 100), mkComp('eq-b', 100), mkComp('weak', 40)] };
  const ranked = rankGroupCorrections(plan, physical, visual);
  assert.equal(ranked.ok, true, JSON.stringify(ranked.errors));
  const d = ranked.decisions.find((x) => x.groupId === SEED);
  assert.equal(d.status, 'ambiguous');
  assert.ok(d.trialId === null || d.trialId === undefined);
  const competing = d.competingTrialIds || [];
  assert.deepEqual([...competing].sort(), ['eq-a', 'eq-b']);
  assert.ok(!competing.includes('weak'), 'weaker trial must not appear in competing set');
});
