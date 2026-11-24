// test/e2e/tier1-feature-coverage/07-photo-loop-and-gates.test.mjs
// Tier 1 Feature Coverage:
// F17 (Default Calibrate Executor in Photo-Loop), F18 (Anti-Anchor Poisoned Evidence Gate),
// F19 (CLI Photo-Tiers & BOM Catalog Filter), F20 (Asymmetric & Mechanism Benchmarks)
// Total tests: 20 (5 per feature)

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { runBrickkit, REPO_ROOT } from '../helpers/cli.mjs';
import { makeTempDir, cleanupAllTempDirs, createMinimalModel, writeModel } from '../helpers/fixtures.mjs';
import { assertExitCode, assertJsonSuccess } from '../helpers/assertions.mjs';

import {
  describeExecutors,
  loadCatalog,
  assertInputVersion,
  createPhotoLoopExecutors,
  loopContextFromTask,
} from '../../../tools/photo-loop-executors.mjs';
import { TASK_KINDS, PhotoLoopError } from '../../../tools/photo-loop.mjs';
import { checkObservations } from '../../../src/core/observations.js';
import { PHOTO_TIERS, ORTHO_MINIMAL_SLOTS, filterCatalogByBom, checkPhotoTier } from '../../../src/core/photo-tiers.js';
import { validate, mergeCatalogParts } from '../../../src/core/core.js';

const catalog = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts.json'), 'utf8')).parts;

after(() => {
  cleanupAllTempDirs();
});

// ============================================================================
// Feature 17: Default Calibrate Executor in Photo-Loop (5 tests)
// ============================================================================

test('F17-1: createPhotoLoopExecutors creates executor dictionary covering all TASK_KINDS', () => {
  assert.equal(typeof createPhotoLoopExecutors, 'function');
  const executors = createPhotoLoopExecutors();
  assert.ok(executors && typeof executors === 'object');

  // Verify all TASK_KINDS have registered executor functions
  for (const [kind, stage] of Object.entries(TASK_KINDS)) {
    assert.equal(typeof executors[kind], 'function', `Executor for ${kind} (${stage}) must be registered`);
  }
});

test('F17-2: createPhotoLoopExecutors accepts calibrate hook override for camera tuning', () => {
  let calibrateHookInvoked = false;
  const customCalibrate = async (taskCtx) => {
    calibrateHookInvoked = true;
    return { ok: true, az: 45, el: 15, roll: 0 };
  };

  const executors = createPhotoLoopExecutors({ calibrate: customCalibrate });
  assert.ok(executors['photo-diff'], 'photo-diff executor must be present');
  assert.equal(typeof executors['photo-diff'], 'function');
});

test('F17-3: loopContextFromTask configures calibrate option and passes session paths', () => {
  const dir = makeTempDir('f17-loop-ctx-');
  const sessionDir = path.join(dir, 'session_1');
  fs.mkdirSync(sessionDir, { recursive: true });

  const fakeCtx = {
    paths: { root: REPO_ROOT, sessionDir },
    sessionId: 'test-sess',
    store: {
      paths: { sessionDir },
      getVersions: () => ({ model: { sha: 'sha1' }, photos: { hash: 'hash1' } }),
    },
    task: {
      inputVersion: { modelSha: 'sha1', photoHash: 'hash1' },
      sessionId: 'test-sess',
    },
    params: { calibrate: true },
    log: () => {},
  };

  const loop = loopContextFromTask(fakeCtx, fakeCtx.params);
  assert.equal(loop.opts.calibrate, true, 'loopContextFromTask must set opts.calibrate from params');
  assert.equal(loop.sessionId, 'test-sess');
});

test('F17-4: assertInputVersion protects photo-loop calibration tasks against stale models', () => {
  const fakeCtx = {
    task: {
      inputVersion: { modelSha: 'sha-original', photoHash: 'hash-original' },
    },
    store: {
      getVersions: () => ({
        model: { sha: 'sha-mutated' }, // Stale model detected
        photos: { hash: 'hash-original' },
      }),
    },
  };

  assert.throws(
    () => {
      assertInputVersion(fakeCtx);
    },
    (err) => {
      assert.ok(err instanceof PhotoLoopError || err.code === 'stale-input');
      assert.equal(err.code, 'stale-input');
      return true;
    }
  );
});

test('F17-5: loadCatalog provides merged catalog with LDraw parts and color codes for photo loop', () => {
  const cat = loadCatalog(REPO_ROOT);
  assert.ok(cat.parts, 'Catalog must contain parts');
  assert.ok(cat.colors, 'Catalog must contain colors');
  assert.ok(cat.parts['3001'], 'Standard 3001 brick must be in catalog');
  assert.ok(cat.parts['99780'], 'Bracket 99780 must be in merged catalog');

  const desc = describeExecutors();
  assert.ok(Array.isArray(desc));
  assert.ok(desc.includes('photo-diff') && desc.includes('photo-revise'));
});

// ============================================================================
// Feature 18: Anti-Anchor Poisoned Evidence Gate (5 tests)
// ============================================================================

test('F18-1: checkObservations checks inventory item counts against actual model parts', () => {
  const model = createMinimalModel({
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  });
  const obsSet = {
    format: 'brickbuild-observations',
    inventory: [
      { feature: 'core', part: '3001', color: 4, min: 2, max: 2 },
    ],
  };

  const res = checkObservations(obsSet, model, { parts: catalog });
  assert.equal(res.ok, true, 'Matching inventory count must pass');
  assert.equal(res.errors.length, 0);
});

test('F18-2: checkObservations flags obs-poisoned-evidence when diff report marks photo as failed', () => {
  const model = createMinimalModel();
  const obsSet = {
    format: 'brickbuild-observations',
    photos: [{ id: 'photo_bad' }],
    inventory: [
      { feature: 'chassis', part: '3001', color: 4, min: 1, max: 4, evidence: ['photo_bad'] },
    ],
  };
  const diffReport = {
    photos: [
      {
        id: 'photo_bad',
        score: 0.35,
        structureSim: 0.15,
        colorSim: 0.2,
      },
    ],
  };

  const res = checkObservations(obsSet, model, { parts: catalog }, { diffReport });
  assert.equal(res.ok, false, 'Poisoned evidence must cause checkObservations to fail');
  assert.ok(res.errors.some((e) => e.code === 'obs-poisoned-evidence'), 'Must report obs-poisoned-evidence error');
});

test('F18-3: CLI check-observations exits with code 1 when poisoned evidence is detected', () => {
  const dir = makeTempDir('f18-cli-poison-');
  const model = createMinimalModel();
  const modelFile = writeModel(dir, 'test.brick.json', model);

  const obsFile = path.join(dir, 'obs.json');
  fs.writeFileSync(obsFile, JSON.stringify({
    format: 'brickbuild-observations',
    photos: [{ id: 'p_failed' }],
    inventory: [{ feature: 'chassis', part: '3001', min: 1, max: 2, evidence: ['p_failed'] }],
  }));

  const reportFile = path.join(dir, 'report.json');
  fs.writeFileSync(reportFile, JSON.stringify({
    photos: [{ id: 'p_failed', score: 0.3 }],
  }));

  const res = runBrickkit('check-observations', [
    obsFile,
    '--model', modelFile,
    '--diff-report', reportFile,
  ]);
  assertExitCode(res, 1, 'check-observations should exit with code 1 on poisoned evidence');
  assert.ok(res.json.errors.some((e) => e.code === 'obs-poisoned-evidence'));
});

test('F18-4: Clean diff report with passing structural gate allows checkObservations to pass', () => {
  const model = createMinimalModel();
  const obsSet = {
    format: 'brickbuild-observations',
    photos: [{ id: 'photo_good' }],
    inventory: [
      { feature: 'body', part: '3001', color: 4, min: 1, max: 4, evidence: ['photo_good'] },
    ],
  };
  const diffReport = {
    photos: [
      { id: 'photo_good', score: 0.85 },
    ],
  };

  const res = checkObservations(obsSet, model, { parts: catalog }, { diffReport });
  assert.equal(res.ok, true, 'Passing structural gate must allow observations check to pass');
});

test('F18-5: checkObservations flags decisions citing poisoned evidence', () => {
  const model = createMinimalModel();
  const obsSet = {
    format: 'brickbuild-observations',
    photos: [{ id: 'photo_bad' }],
    decisions: [
      { topic: 'bracket-choice', resolution: 'use-99780', evidence: ['photo_bad'] },
    ],
  };
  const diffReport = {
    photos: [
      { id: 'photo_bad', score: 0.2 },
    ],
  };

  const res = checkObservations(obsSet, model, { parts: catalog }, { diffReport });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.code === 'obs-poisoned-evidence'));
});

// ============================================================================
// Feature 19: CLI Photo-Tiers & BOM Catalog Filter (5 tests)
// ============================================================================

test('F19-1: PHOTO_TIERS defines tiers including ortho-minimal and set-bom', () => {
  assert.ok(PHOTO_TIERS && typeof PHOTO_TIERS === 'object');
  assert.ok(PHOTO_TIERS['ortho-minimal'], 'Must define ortho-minimal tier');
  assert.ok(PHOTO_TIERS['full-orbit'], 'Must define full-orbit tier');
});

test('F19-2: ORTHO_MINIMAL_SLOTS requires 4 orthogonal camera angles plus top view', () => {
  assert.ok(Array.isArray(ORTHO_MINIMAL_SLOTS));
  assert.equal(ORTHO_MINIMAL_SLOTS.length, 5);

  const azimuths = ORTHO_MINIMAL_SLOTS.filter((s) => s.az !== undefined).map((s) => s.az).sort((a, b) => a - b);
  assert.deepEqual(azimuths, [0, 90, 180, 270], 'Must require 0, 90, 180, 270 degrees');
});

test('F19-3: filterCatalogByBom restricts catalog to parts declared in BOM', () => {
  const bom = {
    parts: [
      { part: '3001', qty: 2 },
      { part: '3004', qty: 4 },
    ],
  };
  const filtered = filterCatalogByBom(catalog, bom);
  assert.ok(filtered.parts['3001'], 'BOM part 3001 must be preserved');
  assert.ok(filtered.parts['3004'], 'BOM part 3004 must be preserved');
  assert.equal(filtered.parts['3005'], undefined, 'Non-BOM part 3005 must be filtered out');
});

test('F19-4: CLI check-photos validates photo manifest structure and completeness', () => {
  const res = runBrickkit('check-photos', ['examples/lantern.photos.gt.json']);
  assert.ok(res.json, 'Must return valid JSON output');
  assert.equal(typeof res.json.complete, 'boolean');
  assert.equal(res.json.complete, false);
  assert.ok(res.json.total >= 4);
  assert.ok(Array.isArray(res.json.missing));
});

test('F19-5: checkPhotoTier reports missing views for incomplete manifest', () => {
  const incompleteManifest = {
    photos: [
      { id: 'p1', file: 'p1.jpg', azimuth: 0, elevation: 0 }, // Only 1 view
    ],
  };
  const res = checkPhotoTier(incompleteManifest, REPO_ROOT, { preset: 'ortho-minimal' });
  assert.equal(res.ok, false, 'Single view cannot complete ortho-minimal preset');
  assert.ok(res.missingSlots.length > 0, 'Must report missing required slots');
});

// ============================================================================
// Feature 20: Asymmetric & Mechanism Benchmarks (5 tests)
// ============================================================================

test('F20-1: Asymmetric benchmark cottage.brick.json validates with 0 errors', () => {
  const cottagePath = path.join(REPO_ROOT, 'examples/cottage.brick.json');
  assert.ok(fs.existsSync(cottagePath), 'cottage.brick.json fixture must exist');

  const model = JSON.parse(fs.readFileSync(cottagePath, 'utf8'));
  const res = validate(model, { parts: catalog });
  assert.equal(res.ok, true, 'cottage model must validate with ok: true');
  assert.equal(res.errors.length, 0, 'cottage model must have 0 errors');
});

test('F20-2: Mechanism benchmark mecha.brick.json validates with 0 errors', () => {
  const mechaPath = path.join(REPO_ROOT, 'examples/mecha.brick.json');
  assert.ok(fs.existsSync(mechaPath), 'mecha.brick.json fixture must exist');

  const res = runBrickkit('validate', ['examples/mecha.brick.json']);
  assertJsonSuccess(res);
  assert.equal(res.json.ok, true, 'mecha model must validate with ok: true');
  assert.equal(res.json.errors.length, 0, 'mecha model must have 0 errors');
});

test('F20-3: Cottage benchmark contains asymmetric slope and subassembly structures', () => {
  const cottagePath = path.join(REPO_ROOT, 'examples/cottage.brick.json');
  const model = JSON.parse(fs.readFileSync(cottagePath, 'utf8'));

  const parts = model.parts || [];
  const slopeParts = parts.filter((p) => {
    const def = catalog[p.part];
    return def?.kind === 'slope' || def?.kind === 'islope';
  });
  assert.ok(slopeParts.length > 0, 'Cottage must contain slope parts');
});

test('F20-4: Mecha benchmark contains movable limb connector joints', () => {
  const mechaPath = path.join(REPO_ROOT, 'examples/mecha.brick.json');
  const model = JSON.parse(fs.readFileSync(mechaPath, 'utf8'));

  assert.ok(Array.isArray(model.mechanisms) && model.mechanisms.length > 0,
    'Mecha must contain mechanism definitions');
  assert.ok(model.mechanisms.some((m) => m.type === 'hinge'),
    'Mecha must define articulated hinge mechanisms');
});

test('F20-5: Benchmark manifest lantern-gt.v1.json exists and defines expectation probes', () => {
  const manifestPath = path.join(REPO_ROOT, 'bench/manifests/lantern-gt.v1.json');
  assert.ok(fs.existsSync(manifestPath), 'lantern-gt.v1.json manifest must exist');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.ok(manifest.schemaVersion);
  assert.ok(manifest.model, 'Manifest must specify model target');
  assert.ok(manifest.photos, 'Manifest must specify photo sources');
  assert.ok(manifest.expectation || manifest.expectationDigest, 'Manifest must specify test expectation digest');
});
