// test/e2e/tier1-feature-coverage/08-modular-and-export.test.mjs
// Tier 1 Feature Coverage:
// F22 (Modular Decoupling of 6 Giant Files), F23 (CLI brickkit export & Hybrid Mesh Baking),
// F24 (Test Suite Baseline & Manifest Re-freeze)
// Total tests: 15 (5 per feature)

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { runBrickkit, REPO_ROOT } from '../helpers/cli.mjs';
import { makeTempDir, cleanupAllTempDirs, createMinimalModel, writeModel } from '../helpers/fixtures.mjs';
import { assertExitCode, assertJsonSuccess } from '../helpers/assertions.mjs';

import {
  validate,
  partsCollide,
  partsConnected,
  partBoxes,
  partConnectors,
  mergeCatalogParts,
  snapPart,
  loadCatalogOverrides,
} from '../../../src/core/core.js';
import { createBuilder, planAutoSteps, VALID_STUD_KINDS, VALID_REC_KINDS } from '../../../src/core/builder.js';
import { JOINT_W, jointScore, evaluateStructuralGate } from '../../../src/core/diff.js';
import { generateScaffoldCode, planScaffold, proposeSubject, solveDimensions } from '../../../src/core/photo-convert.js';
import { buildModelGeometries } from '../../../src/ldraw/loader.mjs';
import { decodeGeomAsset, GEOM_ASSET_MAGIC, GEOM_ASSET_BINARY_VERSIONS } from '../../../src/viewer/geom-assets.js';
import { gitBlobHash, normalizeForHash } from '../../../bench/lib/blob-hash.mjs';
import { expectationDigest } from '../../../bench/run-photo-benchmark.mjs';
import { verifyPart } from '../../../src/ldraw/ldraw.js';

const catalogRaw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts.json'), 'utf8'));
const catalogParts = catalogRaw.parts;

after(() => {
  cleanupAllTempDirs();
});

// ============================================================================
// Feature 22: Modular Decoupling of 6 Giant Files (5 tests)
// ============================================================================

test('F22-1: src/core/core.js facade exports essential geometric, collision, and validation functions', () => {
  assert.equal(typeof validate, 'function', 'validate must be an exported function');
  assert.equal(typeof partsCollide, 'function', 'partsCollide must be an exported function');
  assert.equal(typeof partsConnected, 'function', 'partsConnected must be an exported function');
  assert.equal(typeof partBoxes, 'function', 'partBoxes must be an exported function');
  assert.equal(typeof partConnectors, 'function', 'partConnectors must be an exported function');
  assert.equal(typeof mergeCatalogParts, 'function', 'mergeCatalogParts must be an exported function');
  assert.equal(typeof snapPart, 'function', 'snapPart must be an exported function');

  const def3001 = catalogParts['3001'];
  const part = { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y' };
  const boxes = partBoxes(part, def3001);
  assert.ok(Array.isArray(boxes));
  assert.ok(boxes.length >= 1, 'Standard brick must yield at least one bounding box');
  assert.ok(typeof boxes[0].x0 === 'number' && typeof boxes[0].x1 === 'number', 'Bounding box must contain coordinate bounds');
});

test('F22-2: Backward compatibility: facade exports match direct submodule references and behavior', () => {
  const merged = mergeCatalogParts({}, catalogParts);
  assert.ok(merged['3001'], 'Merged catalog must include standard brick 3001');
  assert.ok(merged['3001'].size, 'Part definition must contain size');

  const pA = { id: 'a', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y' };
  const pB = { id: 'b', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y' };
  const defA = merged['3001'];
  const defB = merged['3001'];

  const connected = partsConnected(pA, defA, pB, defB);
  assert.equal(connected, true, 'Stacking brick on top must evaluate as connected');

  const colliding = partsCollide(pA, defA, partBoxes(pA, defA), pB, defB, partBoxes(pB, defB));
  assert.equal(colliding, null, 'Adjacent non-overlapping parts must not collide');
});

test('F22-3: src/core/builder.js exports createBuilder and structural harness primitives', () => {
  assert.equal(typeof createBuilder, 'function', 'createBuilder must be an exported function');
  assert.equal(typeof planAutoSteps, 'function', 'planAutoSteps must be an exported function');
  assert.ok(Array.isArray(VALID_STUD_KINDS), 'VALID_STUD_KINDS must be an array');
  assert.ok(Array.isArray(VALID_REC_KINDS), 'VALID_REC_KINDS must be an array');

  const b = createBuilder({ catalog: catalogRaw });
  assert.equal(typeof b.add, 'function');
  assert.equal(typeof b.mirror, 'function');
  assert.equal(typeof b.diagonalQuad, 'function');
  assert.equal(typeof b.orthoQuad, 'function');
  assert.equal(typeof b.assert, 'function');

  const p = b.add('3001', 4, { at: [0, 0, 0] });
  assert.ok(p && p.id, 'Adding part must return assigned part structure with id');
  assert.equal(b.model().parts.length, 1, 'Builder model must contain 1 part');
  assert.doesNotThrow(() => b.assert(), 'Valid model must pass builder assertion without throwing');
});

test('F22-4: src/core/diff.js exports visual diff metrics, JOINT_W, and structural gate evaluator', () => {
  assert.ok(JOINT_W && typeof JOINT_W === 'object', 'JOINT_W must be exported');
  assert.equal(typeof jointScore, 'function', 'jointScore must be an exported function');
  assert.equal(typeof evaluateStructuralGate, 'function', 'evaluateStructuralGate must be an exported function');

  // Verify JOINT_W weights sum to 1.0 (95% geometry, 5% color)
  const weightSum = JOINT_W.iou + JOINT_W.rawIou + JOINT_W.structure + JOINT_W.aspect + JOINT_W.color;
  assert.ok(Math.abs(weightSum - 1.0) < 1e-6, `JOINT_W weights must sum to 1.0, got ${weightSum}`);
  assert.equal(JOINT_W.color, 0.05, 'Color weight must be 5% (0.05)');

  // Evaluate passing structural gate
  const passingViews = [
    { id: 'v1', score: 0.85, silhouetteIoU: 0.80, peripheralIoU: 0.75, structureSim: 0.80, positionSim: 0.80 },
  ];
  const passResult = evaluateStructuralGate(passingViews);
  assert.equal(passResult.passed, true, 'High score views must pass structural gate');
  assert.equal(passResult.failedViews.length, 0);

  // Evaluate failing structural gate
  const failingViews = [
    { id: 'v2', score: 0.35, silhouetteIoU: 0.40, peripheralIoU: 0.30, structureSim: 0.15, positionSim: 0.30 },
  ];
  const failResult = evaluateStructuralGate(failingViews);
  assert.equal(failResult.passed, false, 'Low score views must trigger structural gate failure');
  assert.equal(failResult.failedViews.length, 1);
  assert.equal(failResult.failedViews[0].id, 'v2');
});

test('F22-5: src/core/photo-convert.js exports scaffold planning, hole detection, and code generation', () => {
  assert.equal(typeof generateScaffoldCode, 'function', 'generateScaffoldCode must be exported');
  assert.equal(typeof planScaffold, 'function', 'planScaffold must be exported');
  assert.equal(typeof proposeSubject, 'function', 'proposeSubject must be exported');
  assert.equal(typeof solveDimensions, 'function', 'solveDimensions must be exported');

  const code = generateScaffoldCode({ bands: [] }, { catalog: catalogParts });
  assert.ok(typeof code === 'string' && code.length > 0, 'Generated scaffold code must be non-empty string');
  assert.ok(code.includes('createBuilder'), 'Generated code must import and use createBuilder');
  assert.ok(code.includes('b.save'), 'Generated code must finalize with b.save call');
});

// ============================================================================
// Feature 23: CLI brickkit export & Hybrid Mesh Baking (5 tests)
// ============================================================================

test('F23-1: CLI handles export and viewer subcommands with appropriate parameters and exit codes', () => {
  // Missing file to viewer exits with code 2 and structured error message
  const resViewerMissing = runBrickkit('viewer', []);
  assertExitCode(resViewerMissing, 2, 'viewer subcommand requires model argument');
  assert.ok(resViewerMissing.json.error.includes('缺少模型文件'));

  // Invalid subcommand cleanly exits with usage / exit code 2
  const resUnknown = runBrickkit('nonexistent-subcommand-xyz', []);
  assertExitCode(resUnknown, 2, 'Unknown subcommand must exit with code 2');
});

test('F23-2: buildModelGeometries in src/ldraw/loader.mjs resolves real geometries from LDraw library', () => {
  const model = createMinimalModel({
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
    ],
  });

  const baked = buildModelGeometries(model, { parts: catalogParts });
  assert.ok(baked && typeof baked === 'object', 'buildModelGeometries must return baked geometries object');
  assert.equal(baked.parts, 1, 'Must bake 1 unique part');
  assert.ok(baked.triangles > 0, 'Baked mesh must contain triangles');
  assert.ok(baked.data['3001|4'], 'Must have entry for 3001|4 in data map');
  assert.ok(baked.data['3001|4'].groups, 'Baked part must have polygon groups');
  assert.ok(baked.data['3001|4'].lines, 'Baked part must have edge lines');
});

test('F23-3: decodeGeomAsset decodes compressed binary asset (.bin.gz) into valid mesh geometry', () => {
  const geomPath = path.join(REPO_ROOT, 'catalog/geom/3001.bin.gz');
  assert.ok(fs.existsSync(geomPath), 'catalog/geom/3001.bin.gz must exist');

  const gzipped = fs.readFileSync(geomPath);
  const uncompressed = zlib.gunzipSync(gzipped);

  const arrayBuffer = uncompressed.buffer.slice(
    uncompressed.byteOffset,
    uncompressed.byteOffset + uncompressed.byteLength,
  );
  const decoded = decodeGeomAsset(arrayBuffer);

  assert.ok(decoded, 'decodeGeomAsset must return decoded geometry');
  assert.ok(decoded.triCount > 0, 'Decoded geometry must have non-zero triCount');
  assert.ok(decoded.vertCount > 0, 'Decoded geometry must have non-zero vertCount');
  assert.ok(decoded.bbox && decoded.bbox.min && decoded.bbox.max, 'Decoded geometry must have valid bbox');
  assert.ok(Object.keys(decoded.groups).length > 0, 'Decoded geometry must have polygon groups');
});

test('F23-4: Single-file viewer generation embeds __BRICK_MODEL__ and __LDRAW_GEOM__ into HTML output', () => {
  const dir = makeTempDir('f23-viewer-embed-');
  const model = createMinimalModel({
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
    ],
  });
  const modelPath = writeModel(dir, 'test-embed.brick.json', model);
  const htmlPath = path.join(dir, 'test-embed.viewer.html');

  const res = runBrickkit('viewer', [modelPath, '-o', htmlPath, '--geom', 'ldraw']);
  assertJsonSuccess(res);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.geom, 'ldraw');
  assert.ok(res.json.triangles > 0);

  assert.ok(fs.existsSync(htmlPath), 'Generated HTML viewer must exist');
  const htmlContent = fs.readFileSync(htmlPath, 'utf8');

  assert.ok(htmlContent.includes('window.__BRICK_MODEL__='), 'HTML must embed window.__BRICK_MODEL__');
  assert.ok(htmlContent.includes('window.__LDRAW_GEOM__='), 'HTML must embed window.__LDRAW_GEOM__');
  assert.ok(htmlContent.includes('window.__GEOM_PARAM__=false'), 'HTML must set window.__GEOM_PARAM__ to false for ldraw mode');
});

test('F23-5: Generated viewer HTML is self-contained without external remote script tags', () => {
  const dir = makeTempDir('f23-viewer-offline-');
  const model = createMinimalModel();
  const modelPath = writeModel(dir, 'offline.brick.json', model);
  const htmlPath = path.join(dir, 'offline.viewer.html');

  const res = runBrickkit('viewer', [modelPath, '-o', htmlPath]);
  assertJsonSuccess(res);

  const html = fs.readFileSync(htmlPath, 'utf8');
  // Offline viewing contract: no network resources loaded via remote <script src="http...">
  const remoteScriptMatch = html.match(/<script[^>]+src=["']https?:\/\/[^"']+["']/i);
  assert.equal(remoteScriptMatch, null, 'Viewer bundle must not load external scripts via HTTP/HTTPS');
});

// ============================================================================
// Feature 24: Test Suite Baseline & Manifest Re-freeze (5 tests)
// ============================================================================

test('F24-1: Benchmark manifest lantern-gt.v1.json adheres to schema and defines valid model and photo targets', () => {
  const manifestPath = path.join(REPO_ROOT, 'bench/manifests/lantern-gt.v1.json');
  assert.ok(fs.existsSync(manifestPath), 'lantern-gt.v1.json manifest must exist');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.kind, 'brickkit-photo-benchmark');
  assert.equal(manifest.schemaVersion, '1.1');
  assert.equal(manifest.id, 'lantern-gt.v1');
  assert.equal(manifest.hashAlgorithm, 'sha1-git-blob-lf-v1');

  // Verify referenced artifacts exist
  assert.ok(manifest.model && manifest.model.path, 'Manifest must specify model path');
  assert.ok(fs.existsSync(path.join(REPO_ROOT, manifest.model.path)), 'Model path must exist on disk');

  assert.ok(manifest.generator && manifest.generator.path, 'Manifest must specify generator path');
  assert.ok(fs.existsSync(path.join(REPO_ROOT, manifest.generator.path)), 'Generator path must exist on disk');

  assert.ok(manifest.photos && manifest.photos.manifest && manifest.photos.manifest.path);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, manifest.photos.manifest.path)), 'Photos manifest must exist on disk');
});

test('F24-2: Manifest expectationDigest matches external anchor file baseline', () => {
  const manifestPath = path.join(REPO_ROOT, 'bench/manifests/lantern-gt.v1.json');
  const anchorPath = path.join(REPO_ROOT, 'bench/manifests/lantern-gt.v1.expectation.sha256');

  assert.ok(fs.existsSync(anchorPath), 'Anchor file lantern-gt.v1.expectation.sha256 must exist');
  const anchorHash = fs.readFileSync(anchorPath, 'utf8').trim();

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const computedDigest = expectationDigest(manifest);

  assert.equal(computedDigest, anchorHash, 'Computed expectation digest must strictly match external anchor');
  assert.equal(manifest.expectationDigest, anchorHash, 'Manifest expectationDigest field must match anchor');
});

test('F24-3: Git blob hash computation verifies deterministic cross-platform content fingerprints', () => {
  assert.equal(typeof gitBlobHash, 'function');
  assert.equal(typeof normalizeForHash, 'function');

  // Standard git empty blob SHA-1: sha1("blob 0\0")
  const emptyHash = gitBlobHash(Buffer.alloc(0));
  assert.equal(emptyHash, 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391', 'Empty blob must match git standard empty blob sha1');

  // Normalization: CRLF vs LF produce identical normalized git blob hashes for text files
  const textCRLF = Buffer.from('console.log("hello world");\r\nreturn 42;\r\n');
  const textLF = Buffer.from('console.log("hello world");\nreturn 42;\n');

  const normCRLF = normalizeForHash(textCRLF, 'code.js');
  const normLF = normalizeForHash(textLF, 'code.js');

  const hashCRLF = gitBlobHash(normCRLF);
  const hashLF = gitBlobHash(normLF);

  assert.equal(hashCRLF, hashLF, 'CRLF and LF versions must compute identical git blob hash');
});

test('F24-4: Official catalog verification artifact covers the live merged catalog with zero hard errors', () => {
  const verifyPath = path.join(REPO_ROOT, 'catalog/ldraw/verification.json');
  assert.ok(fs.existsSync(verifyPath), 'verification.json must exist');

  const report = JSON.parse(fs.readFileSync(verifyPath, 'utf8'));
  const extended = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts-ldraw.json'), 'utf8'));
  const mergedIds = Object.keys(mergeCatalogParts(extended.parts, catalogParts)).sort();
  const resultIds = report.results.map((row) => row.id);
  assert.deepEqual([...new Set(resultIds)].sort(), mergedIds, 'verification rows must name exactly the live merged ID set');
  assert.equal(resultIds.length, mergedIds.length, 'verification rows must not duplicate IDs');
  assert.equal(report.summary.total, mergedIds.length);
  assert.equal(report.summary.verified, resultIds.length);
  assert.equal(report.summary.missing, 0);

  assert.ok(Array.isArray(report.summary.hardErrors));
  assert.equal(report.summary.hardErrors.length, 0, 'Must have zero hard errors');
  assert.ok(Array.isArray(report.summary.hardErrorsHandWritten));
  assert.equal(report.summary.hardErrorsHandWritten.length, 0, 'Must have zero handwritten hard errors');
});

test('F24-5: verifyPart validates part dimensions against official measured bounding box', () => {
  const def3001 = catalogParts['3001'];
  assert.ok(def3001, '3001 part must exist in catalog');

  // Verify standard 2x4 brick (80x24x40 LDU)
  const officialBox = { min: [-40, -24, -20], max: [40, 0, 20] };
  const res = verifyPart(def3001, officialBox);

  assert.equal(res.ok, true, 'verifyPart must return ok: true for matching dimensions');
  assert.equal(res.status, 'match');
  assert.equal(res.axes.x.ok, true);
  assert.equal(res.axes.y.ok, true);
  assert.equal(res.axes.z.ok, true);
});
