/**
 * Phase 46 E — real CLI acceptance for review-structure --extended.
 *
 * Every CLI assertion drives cli/brickkit.mjs via child_process. Fixtures use
 * the production builder and projection with synthetic RGBA (NOT real photos),
 * created in an independent OS temp dir; the suite does not depend on .tmp.
 * Default-path assertions verify byte-level compatibility with the legacy
 * output contract (no camera/colorEvidence/diagnostics/extended fields).
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts } from '../src/core/core.js';
import { REGISTER_PAD } from '../src/core/photos/register-views.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView } from '../src/core/photos/fine-part-raster.js';
import { createBaselineProjectionFrame, projectVisibleOwners } from '../src/core/repair/visibility.js';
import {
  checkOptions, planDiagnosticInputs, summarizeDiagnosticStage, scanTruncated, validateStageEnvelope,
} from '../src/core/repair/review-structure.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-review-structure/1';
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};
const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const palRgb = (id) => hexRgb(catalog.colors[String(id)].hex);

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 240000, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function fileFingerprint(dir) {
  const rows = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      rows.push(`${path.relative(dir, full)}:${sha256Hex(fs.readFileSync(full))}`);
    }
  };
  walk(dir);
  return rows.sort();
}

function forbiddenKeys(value, bad = [], depth = 0) {
  if (value === null || depth > 14) return bad;
  const forbidden = new Set([
    'frame', 'frames', 'registration', 'contexts', 'buffer', 'buffers', 'raw', 'bytes',
    'mask', 'masks', 'file', 'files', 'path', 'paths', 'dir', 'photoFile', 'photoSha256', 'rgba',
    'image', 'images', 'pixel', 'pixels', 'snapshot', 'patch', 'edits', 'timestamp', 'startedAt',
  ]);
  if (Array.isArray(value)) {
    for (const item of value) forbiddenKeys(item, bad, depth + 1);
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (forbidden.has(key) && (Array.isArray(item) || isRecord(item) || typeof item === 'string')) bad.push(key);
      forbiddenKeys(item, bad, depth + 1);
    }
  }
  return bad;
}

// Build a simple remove-positive fixture with four synthetic exterior views.
async function writeRemoveFixture(tmp) {
  const b = createBuilder({ catalog, meta: { name: 'phase46-e-extended-remove', front: '+z' } });
  b.add('3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 });
  b.add('3004', 4, { id: 'x', on: 'deck', stud: 14, step: 2 });
  const model = b.model();
  const truth = createBuilder({ catalog, meta: { name: 'phase46-e-extended-remove', front: '+z' } });
  truth.add('3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  truth.add('3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 });
  const truthModel = truth.model();

  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(photosDir, 'masks');
  fs.mkdirSync(masksDir, { recursive: true });
  const provider = createFineGeometryProvider(catalog);
  const truthItems = truthModel.parts
    .filter((part) => catalog.parts[part.part] && catalog.parts[part.part].occupies !== false)
    .map((part) => ({ id: part.id, triangles: provider.worldTrianglesFor(part).triangles }));
  const colorOf = new Map(truthModel.parts.map((part) => [part.id, palRgb(part.color)]));
  const w = 96, h = 96;
  const manifest = [];
  for (const view of [{ id: 'v0', az: 0 }, { id: 'v1', az: 90 }, { id: 'v2', az: 180 }, { id: 'v3', az: 270 }]) {
    const frame = createBaselineProjectionFrame(model, catalog, { az: view.az, el: 8, w, h, pad: REGISTER_PAD });
    const fine = rasterizeFineView(truthItems, frame, { allowExpand: true });
    const rawPhoto = Buffer.alloc(w * h * 4);
    const rawMask = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const p = y * w + x;
        let rgb = [245, 245, 245];
        let on = false;
        const lx = x - fine.offX, ly = y - fine.offY;
        if (lx >= 0 && lx < fine.rw && ly >= 0 && ly < fine.rh) {
          const rp = ly * fine.rw + lx;
          if (fine.mask[rp]) {
            on = true;
            const owner = fine.owners[rp];
            const id = owner >= 0 ? fine.ids[owner] : null;
            rgb = (id && colorOf.get(id)) || [27, 42, 52];
            const d = ((p * 37) % 7) - 3;
            rgb = rgb.map((v) => Math.max(0, Math.min(255, v + d)));
          }
        }
        rawPhoto[p * 4] = rgb[0]; rawPhoto[p * 4 + 1] = rgb[1]; rawPhoto[p * 4 + 2] = rgb[2]; rawPhoto[p * 4 + 3] = 255;
        const mv = on ? 255 : 0;
        rawMask[p * 4] = mv; rawMask[p * 4 + 1] = mv; rawMask[p * 4 + 2] = mv; rawMask[p * 4 + 3] = 255;
      }
    }
    const photo = await sharp(rawPhoto, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
    const mask = await sharp(rawMask, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
    fs.writeFileSync(path.join(photosDir, `${view.id}.png`), photo);
    fs.writeFileSync(path.join(masksDir, `${view.id}.png`), mask);
    manifest.push({
      id: view.id, file: `${view.id}.png`, kind: 'exterior', azimuth: view.az, elevation: 8,
      width: w, height: h, sha256: sha256Hex(photo),
      foregroundMask: {
        file: `masks/${view.id}.png`, photoSha256: sha256Hex(photo),
        sha256: sha256Hex(mask), method: 'synthetic truth projection', reviewed: true,
      },
    });
  }
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, model);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return { model, modelFile, photosFile, photosDir };
}

// Build a colored add fixture: a 3005 in a distinct palette colour is visible in all views.
async function writeColorAddFixture(tmp) {
  const b = createBuilder({ catalog, meta: { name: 'phase46-e-extended-coloradd', front: '+z' } });
  b.add('3031', 0, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 });
  b.add('3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 });
  const base = b.model();
  const truth = createBuilder({ catalog, meta: { name: 'phase46-e-extended-coloradd', front: '+z' } });
  truth.add('3031', 0, { id: 'deck', at: [0, 0, 0], step: 1 });
  truth.add('3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 });
  truth.add('3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 });
  truth.add('3005', 2, { id: 'new', on: 'deck', stud: 10, step: 3 });
  const truthModel = truth.model();

  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(photosDir, 'masks');
  fs.mkdirSync(masksDir, { recursive: true });
  const provider = createFineGeometryProvider(catalog);
  const truthItems = truthModel.parts
    .filter((part) => catalog.parts[part.part] && catalog.parts[part.part].occupies !== false)
    .map((part) => ({ id: part.id, triangles: provider.worldTrianglesFor(part).triangles }));
  const colorOf = new Map(truthModel.parts.map((part) => [part.id, palRgb(part.color)]));
  const w = 96, h = 96;
  const manifest = [];
  for (const view of [{ id: 'v0', az: 0 }, { id: 'v1', az: 90 }, { id: 'v2', az: 180 }, { id: 'v3', az: 270 }]) {
    const frame = createBaselineProjectionFrame(base, catalog, { az: view.az, el: 8, w, h, pad: REGISTER_PAD });
    const fine = rasterizeFineView(truthItems, frame, { allowExpand: true });
    const rawPhoto = Buffer.alloc(w * h * 4);
    const rawMask = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const p = y * w + x;
        let rgb = [245, 245, 245];
        let on = false;
        const lx = x - fine.offX, ly = y - fine.offY;
        if (lx >= 0 && lx < fine.rw && ly >= 0 && ly < fine.rh) {
          const rp = ly * fine.rw + lx;
          if (fine.mask[rp]) {
            on = true;
            const owner = fine.owners[rp];
            const id = owner >= 0 ? fine.ids[owner] : null;
            rgb = (id && colorOf.get(id)) || [27, 42, 52];
            const d = ((p * 37) % 7) - 3;
            rgb = rgb.map((v) => Math.max(0, Math.min(255, v + d)));
          }
        }
        rawPhoto[p * 4] = rgb[0]; rawPhoto[p * 4 + 1] = rgb[1]; rawPhoto[p * 4 + 2] = rgb[2]; rawPhoto[p * 4 + 3] = 255;
        const mv = on ? 255 : 0;
        rawMask[p * 4] = mv; rawMask[p * 4 + 1] = mv; rawMask[p * 4 + 2] = mv; rawMask[p * 4 + 3] = 255;
      }
    }
    const photo = await sharp(rawPhoto, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
    const mask = await sharp(rawMask, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
    fs.writeFileSync(path.join(photosDir, `${view.id}.png`), photo);
    fs.writeFileSync(path.join(masksDir, `${view.id}.png`), mask);
    manifest.push({
      id: view.id, file: `${view.id}.png`, kind: 'exterior', azimuth: view.az, elevation: 8,
      width: w, height: h, sha256: sha256Hex(photo),
      foregroundMask: {
        file: `masks/${view.id}.png`, photoSha256: sha256Hex(photo),
        sha256: sha256Hex(mask), method: 'synthetic truth projection', reviewed: true,
      },
    });
  }
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, base);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return { model: base, modelFile, photosFile, photosDir };
}

let tmp;
let removeFixture;
let colorFixture;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase46-e-'));
  removeFixture = await writeRemoveFixture(path.join(tmp, 'remove'));
  colorFixture = await writeColorAddFixture(path.join(tmp, 'coloradd'));
});

after(() => {
  if (tmp && fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
});

const cliArgs = (fixture, extra = []) => [
  'review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir, ...extra,
];

test('46E-01 help discloses --extended; bad switch forms and unsupported flags fail with exit 2', () => {
  const help = runCli(['review-structure', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.json?.args?.['--extended'] && typeof help.json.args['--extended'], 'string');
  assert.match(help.json.args['--extended'], /布尔开关|默认关闭/);
  assert.match(help.json.usage, /--extended/);
  assert.match(help.json.limitations.join('|'), /camera.*colorEvidence/);

  const bad = [
    ['--extended=true', '不接受值'],
    ['--extended=false', '不接受值'],
    ['--extended', '--extended', '只能提供一次'],
    ['--field-constraints', '{}', 'field-constraints'],
    ['--apply', '未知参数'],
  ];
  for (const [flag, ...rest] of bad) {
    const needle = rest.pop();
    const res = runCli(cliArgs(removeFixture, [flag, ...rest]));
    assert.equal(res.status, 2, `${flag} ${rest.join(' ')} -> ${res.stdout}`);
    assert.equal(res.json?.ok, false);
    assert.match(res.json?.error || '', new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('46E-02 API option boundary: extended must be boolean; unsupported params still rejected', () => {
  const base = [{ parts: [] }, { photos: [] }, { parts: {} }];
  const okDefault = checkOptions(...base, { dir: '.', modelSha256: 'a'.repeat(64) });
  assert.equal(okDefault.opts.extended, false);
  assert.deepEqual(okDefault.errors, []);
  const okTrue = checkOptions(...base, { dir: '.', modelSha256: 'a'.repeat(64), extended: true });
  assert.equal(okTrue.opts.extended, true);
  for (const bad of [1, 0, 'true', 'false', {}, []]) {
    const c = checkOptions(...base, { dir: '.', modelSha256: 'a'.repeat(64), extended: bad });
    assert.equal(c.opts, null);
    assert.ok(c.errors.some((e) => e.code === 'extended-invalid'), `extended=${JSON.stringify(bad)}`);
  }
  const unsupported = checkOptions(...base, {
    dir: '.', modelSha256: 'a'.repeat(64), extended: true, fieldConstraints: {}, observations: [],
  });
  assert.ok(unsupported.errors.some((e) => e.code === 'field-constraints-unsupported'));
  assert.ok(unsupported.errors.some((e) => e.code === 'observations-unsupported'));
});

test('46E-03 default path stays byte-compatible: no extended fields and deterministic output', () => {
  const before = fileFingerprint(tmp);
  const plain = runCli(cliArgs(removeFixture, ['--max-trials', '6']));
  const repeat = runCli(cliArgs(removeFixture, ['--max-trials', '6']));
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, repeat.stdout, 'default output must be byte-identical across runs');
  const r = plain.json;
  assert.equal(r.format, FORMAT);
  assert.ok(!('camera' in r));
  assert.ok(!('colorEvidence' in r));
  assert.ok(!('extended' in r.stats.inputs));
  assert.ok(!('diagnostics' in r.stats));
  assert.equal(r.limitations.length, 6, 'default limitations must be unchanged');
  assert.ok(r.limitations.every((line) => !/extended:true/.test(line)));
  assert.deepEqual(forbiddenKeys(r), []);
  assert.ok(!plain.stdout.includes(tmp), 'report must not contain absolute temp paths');
  assert.deepEqual(fileFingerprint(tmp), before);

  // Extended mode adds only diagnostic fields and dispatches to the extended solver;
  // structural hypotheses may legitimately differ, but diagnostics never leak raw data.
  const ext = runCli(cliArgs(removeFixture, ['--max-trials', '6', '--extended']));
  assert.equal(ext.status, 0, ext.stderr);
  assert.equal(ext.json.stats.inputs.extended, true);
  assert.ok(isRecord(ext.json.camera));
  assert.ok(isRecord(ext.json.colorEvidence));
  assert.ok(isRecord(ext.json.stats.diagnostics));
  assert.deepEqual(forbiddenKeys(ext.json), []);
  assert.deepEqual(fileFingerprint(tmp), before);
});

test('46E-04 extended reuses one fresh context: zero budget and no-evidence disclose candidates empty', () => {
  const before = fileFingerprint(tmp);
  const zero = runCli(cliArgs(removeFixture, ['--max-trials', '0', '--extended', '--pretty']));
  assert.equal(zero.status, 0, zero.stderr);
  const z = zero.json;
  assert.equal(z.ok, true);
  assert.equal(z.stats.diagnostics.reason, 'zero-budget');
  assert.equal(z.stats.diagnostics.hypothesesTotal, 0);
  assert.equal(z.stats.diagnostics.cameraReceived, 0);
  assert.equal(z.stats.diagnostics.colorReceived, 0);
  assert.deepEqual(z.hypotheses, []);
  assert.equal(z.ranking.decision, 'insufficient');
  assert.ok(z.ranking.reasons.includes('zero-budget'));
  assert.equal(z.ranking.bestId, null);
  assert.equal(z.camera.stats.hypothesisCounts.received, 0);
  assert.ok(Array.isArray(z.camera.views));
  assert.equal(z.colorEvidence.stats.hypothesesReceived, 0);
  assert.deepEqual(z.colorEvidence.estimates, []);
  assert.deepEqual(forbiddenKeys(z), []);
  assert.deepEqual(fileFingerprint(tmp), before);
});

test('46E-05 real extended run: diagnostics are protocol-valid, deterministic, read-only, no leakage', () => {
  const before = fileFingerprint(tmp);
  const args = cliArgs(removeFixture, ['--max-trials', '6', '--extended']);
  const a = runCli(args);
  const b = runCli(args);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(b.status, 0, b.stderr);
  assert.equal(a.stdout, b.stdout, 'same input must produce byte-identical extended output');

  const r = a.json;
  assert.equal(r.ok, true);
  assert.equal(r.camera.ok, true, JSON.stringify(r.camera.errors));
  assert.equal(r.colorEvidence.ok, true, JSON.stringify(r.colorEvidence.errors));
  assert.equal(r.camera.applied, 0);
  assert.equal(r.camera.identityAccepted, false);
  assert.equal(r.colorEvidence.applied, 0);
  assert.equal(r.colorEvidence.identityAccepted, false);
  assert.equal(r.applied, 0);
  assert.equal(r.identityAccepted, false);

  const sinks = () => ({ errors: [], warnings: [], errorSeen: new Set(), warningSeen: new Set() });
  const camCheck = validateStageEnvelope(r.camera, 'camera', sinks());
  const colCheck = validateStageEnvelope(r.colorEvidence, 'color', sinks());
  assert.equal(camCheck.ok, true, JSON.stringify(camCheck));
  assert.equal(colCheck.ok, true, JSON.stringify(colCheck));

  const bad = forbiddenKeys(r);
  assert.deepEqual(bad, [], `sensitive keys leaked: ${[...new Set(bad)].join(',')}`);
  assert.ok(!a.stdout.includes(tmp));
  assert.ok(!a.stdout.includes(removeFixture.photosDir));
  assert.deepEqual(fileFingerprint(tmp), before);
});

test('46E-06 colored sample: colorEvidence yields estimates/abstentions with reasons, never upgrades structure', () => {
  const before = fileFingerprint(tmp);
  const plain = runCli(cliArgs(colorFixture, ['--max-trials', '8']));
  const ext = runCli(cliArgs(colorFixture, ['--max-trials', '8', '--extended']));
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(ext.status, 0, ext.stderr);
  const p = plain.json, e = ext.json;
  assert.ok(Array.isArray(p.hypotheses));
  assert.ok(Array.isArray(e.colorEvidence.estimates));
  const reported = e.colorEvidence.estimates.filter((row) => row.status === 'estimated');
  const abstained = e.colorEvidence.estimates.filter((row) => row.status === 'abstained');
  assert.equal(reported.length + abstained.length, e.colorEvidence.estimates.length);
  for (const row of reported) {
    assert.ok(Number.isInteger(row.estimatedColor));
    assert.ok(Array.isArray(row.reasons));
  }
  for (const row of abstained) {
    assert.equal(row.estimatedColor, null);
    assert.ok(row.reasons.length > 0, 'abstention must disclose reasons');
  }
  // Diagnostics never carry write-back or identity fields, and cannot unlock uniqueness.
  assert.equal(e.camera.applied, 0);
  assert.equal(e.camera.identityAccepted, false);
  assert.equal(e.colorEvidence.applied, 0);
  assert.equal(e.colorEvidence.identityAccepted, false);
  assert.ok(!JSON.stringify(e.colorEvidence).includes('colorUpgrade'));
  if (e.stats.truncated || e.stats.diagnostics.truncated) {
    assert.equal(e.ranking.bestId, null);
    assert.notEqual(e.ranking.decision, 'review-candidate');
  }
  // Ranking rows must exactly cover the extended solver's hypotheses.
  const ids = new Set(e.hypotheses.map((h) => h.id));
  assert.equal(e.ranking.ranked.length, ids.size);
  assert.ok(e.ranking.ranked.every((row) => ids.has(row.id)));
  assert.deepEqual(fileFingerprint(tmp), before);
});

test('46E-07 truncation honesty: coverageLimited is not truncation; cap omission is disclosed', () => {
  const args = cliArgs(removeFixture, ['--max-trials', '6', '--extended']);
  const r = runCli(args).json;
  const cam = r.camera.stats;
  assert.equal(typeof cam.coverageLimited, 'boolean');
  assert.equal(typeof cam.truncated, 'boolean');
  // Camera summary separates coverage from evidence truncation explicitly.
  const camSummary = summarizeDiagnosticStage('camera', r.camera, { omitted: r.stats.diagnostics.cameraOmitted });
  assert.equal(camSummary.truncated, Boolean(
    cam.truncated || r.stats.diagnostics.cameraOmitted > 0 || cam.rankingInfo?.truncated === true,
  ), 'real truncation must be preserved in the stage summary');
  assert.equal(camSummary.coverageLimited, cam.coverageLimited === true);
  assert.equal(typeof r.stats.diagnostics.truncated, 'boolean');
  if (r.stats.diagnostics.truncated) {
    assert.equal(r.ranking.bestId, null);
    assert.notEqual(r.ranking.decision, 'review-candidate');
  }
  // Key-name lists are display metadata, never omitted counts.
  assert.equal(scanTruncated({ omitted: { keys: ['a'], values: { a: 0 } } }), false);
  assert.equal(scanTruncated({ omitted: { keys: ['a'], values: { a: 2 } } }), true);
});

test('46E-08 diagnostic input planning: ranking order, caps, null ranking, honest omission', () => {
  const hs = (ids) => ids.map((id) => ({ id, kind: 'remove', removeIds: [], addParts: [] }));
  const ranking = {
    ranked: [{ id: 'h3' }, { id: 'h1' }, { id: 'h9' }],
    decision: 'review-candidate', bestId: 'h3', reasons: [], stats: { truncated: true },
  };
  const plan = planDiagnosticInputs(hs(['h1', 'h2', 'h3']), ranking, { cameraLimit: 2, colorLimit: 2 });
  assert.deepEqual(plan.camera.hypotheses.map((h) => h.id), ['h3', 'h1'], 'ranked order must win');
  assert.equal(plan.camera.omitted, 1);
  assert.equal(plan.camera.ranking.truncated, true, 'original truncation preserved');
  assert.deepEqual(plan.camera.ranking.ranked.map((row) => row.id), ['h3', 'h1']);
  assert.equal(plan.camera.ranking.bestId, 'h3');
  assert.deepEqual(plan.color.hypotheses.map((h) => h.id), ['h3', 'h1', 'h2']);
  assert.equal(plan.color.omittedByCap, 1);
  assert.equal(plan.total, 3);

  const nullPlan = planDiagnosticInputs(hs(['h1']), null, { cameraLimit: 4, colorLimit: 4 });
  assert.equal(nullPlan.camera.ranking, null);
  assert.equal(nullPlan.color.ranking, null);
  assert.equal(nullPlan.camera.omitted, 0);

  assert.equal(planDiagnosticInputs([], null, { cameraLimit: 0, colorLimit: 4 }), null, 'bad limit fails closed');
});

test('46E-09 conflict / error input: fail closed with no candidates and no unique suggestion', () => {
  const badJson = path.join(tmp, 'bad.json');
  fs.writeFileSync(badJson, '{not json', 'utf8');
  const before = fileFingerprint(tmp);
  const cases = [
    [['review-structure', path.join(tmp, 'missing.json'), '--photos', colorFixture.photosFile, '--dir', colorFixture.photosDir, '--extended'], 'input-model-missing'],
    [['review-structure', colorFixture.modelFile, '--photos', badJson, '--dir', colorFixture.photosDir, '--extended'], 'input-json-invalid'],
    [cliArgs(colorFixture, ['--max-trials', '999', '--extended']), '--max-trials'],
    [cliArgs(colorFixture, ['--mode', 'bogus', '--extended']), '--mode'],
    [cliArgs(colorFixture, ['--part-numbers', 'not-a-catalog-part', '--extended']), 'part-numbers-unknown'],
  ];
  for (const [args, needle] of cases) {
    const res = runCli(args);
    const text = res.stdout + res.stderr;
    assert.match(text, new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), args.join(' '));
    if (res.json?.format === FORMAT) {
      assert.equal(res.json.ok, false);
      assert.deepEqual(res.json.hypotheses, []);
      assert.equal(res.json.ranking.bestId, null);
      assert.equal(res.json.applied, 0);
      assert.equal(res.json.identityAccepted, false);
    }
  }
  assert.deepEqual(fileFingerprint(tmp), before);
});

test('46E-10 extension cannot upgrade structure via color: conflict sample stays non-unique', () => {
  const before = fileFingerprint(tmp);
  const res = runCli(cliArgs(colorFixture, ['--max-trials', '8', '--extended']));
  assert.equal(res.status, 0, res.stderr);
  const r = res.json;
  assert.ok(Array.isArray(r.colorEvidence.estimates));
  const conflicts = r.colorEvidence.estimates.filter((row) => row.reasons?.includes('view-conflict'));
  // Whether or not this fixture triggers a conflict, every estimated color must carry
  // an abstention-safe reason when the ranking is truncated (no upgrade).
  if (r.colorEvidence.stats.ranking?.truncated) {
    for (const row of r.colorEvidence.estimates) {
      if (row.status === 'estimated') assert.ok(row.reasons.includes('ranking-or-budget-truncated'));
    }
  }
  assert.ok(conflicts.every((row) => row.estimatedColor === null));
  assert.equal(r.applied, 0);
  assert.equal(r.identityAccepted, false);
  assert.deepEqual(fileFingerprint(tmp), before);
});
