// test/e2e/tier5-adversarial-hardening/01-challenger-fail-closed.test.mjs
// Tier 5 Challenger Adversarial Hardening E2E:
//   - T5-1: CLI malformed/missing/invalid args fail closed across core & export commands
//   - T5-2: Benchmark manifest tamper + diff gate veto + photo-loop control-char & path-traversal fail-closed
//   - T5-3: All 6 structural/motion defect audit codes trigger reliably under validate --seam-audit --motion-audit
//   - T5-4: Mask binary & HTTP server adversarial payloads rejected (fake PNG, SHA mismatch, degenerate all-0/all-1, path traversal)

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

import { REPO_ROOT, runBrickkit } from '../helpers/cli.mjs';
import { cleanupAllTempDirs, createMinimalModel, makeTempDir } from '../helpers/fixtures.mjs';
import { assertExitCode } from '../helpers/assertions.mjs';
import { mergeCatalogParts, validate } from '../../../src/core/core.js';
import { evaluateStructuralGate } from '../../../src/core/diff.js';
import {
  EXTERNAL_MASK_SCHEMA,
  ExternalPhotoMaskError,
  loadExternalPhotoMask,
} from '../../../src/core/external-photo-mask.js';
import { encodeBinaryPngBuffer } from '../../../src/viewer/photo-workbench.js';
import { createSessionServer } from '../../../src/core/session-server.js';
import { SessionError, resolveInside } from '../../../src/core/session-store.js';
import { PhotoLoopError, assertArg } from '../../../tools/photo-loop/protocol.mjs';
import {
  expectationDigest,
  runFreeze,
  writeExpectationAnchor,
} from '../../../bench/run-photo-benchmark.mjs';
import { hashFile } from '../../../bench/lib/blob-hash.mjs';

const curated = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts.json'), 'utf8')).parts;
const ext = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts;
const colors = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/colors.json'), 'utf8')).colors;
const cat = { parts: mergeCatalogParts(ext, curated), colors };

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const quietLog = { log() {}, warn() {}, error() {} };

after(() => {
  cleanupAllTempDirs();
});

test('T5-1: CLI malformed, missing, and invalid flag inputs fail closed with non-zero exit codes', () => {
  const dir = makeTempDir('t5-cli-bad-');
  const missingModel = path.join(dir, 'does-not-exist.brick.json');
  const badJsonPath = path.join(dir, 'bad.brick.json');
  fs.writeFileSync(badJsonPath, '{ not valid json', 'utf8');

  const valMissing = runBrickkit('validate', [missingModel]);
  assert.notEqual(valMissing.code, 0, 'validate on missing file must exit non-zero');

  const valBadJson = runBrickkit('validate', [badJsonPath]);
  assert.notEqual(valBadJson.code, 0, 'validate on invalid JSON must exit non-zero');

  const expMissing = runBrickkit('export', [missingModel, '-o', path.join(dir, 'out.viewer.html')]);
  assert.notEqual(expMissing.code, 0, 'export on missing model must exit non-zero');

  const bookMissing = runBrickkit('booklet', [missingModel, '-o', path.join(dir, 'out.booklet.pdf')]);
  assert.notEqual(bookMissing.code, 0, 'booklet on missing model must exit non-zero');

  const scBadDims = runBrickkit('scaffold', [
    '--photos', path.join(REPO_ROOT, 'examples/lantern.photos.gt.json'),
    '--dir', path.join(REPO_ROOT, 'examples/lantern-photos-gt'),
    '--dims', 'bad-dims',
  ]);
  assert.notEqual(scBadDims.code, 0, 'scaffold with malformed --dims must exit non-zero');

  const obsMissing = runBrickkit('check-observations', [
    path.join(dir, 'missing.obs.json'),
    '--model', path.join(REPO_ROOT, 'examples/cottage.brick.json'),
  ]);
  assert.notEqual(obsMissing.code, 0, 'check-observations with missing file must exit non-zero');
});

test('T5-2: Benchmark manifest tamper, structuralGate single-view vetoes, and photo-loop sandbox boundaries fail closed', () => {
  // 1) Benchmark manifest expectation + self-consistent digest tamper must be caught by external anchor
  const benchDir = makeTempDir('t5-bench-tamper-');
  for (const d of ['src', 'test', 'docs', 'bench', 'dist']) fs.mkdirSync(path.join(benchDir, d), { recursive: true });
  fs.writeFileSync(path.join(benchDir, 'm.json'), '{"meta":{},"parts":[]}\n');
  fs.writeFileSync(path.join(benchDir, 'gen.mjs'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(benchDir, 'p.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0x00]));
  fs.writeFileSync(path.join(benchDir, 'src', 'code.js'), 'export const y = 2;\n');
  fs.writeFileSync(path.join(benchDir, 'test', 'code.test.mjs'), '// t\n');
  fs.writeFileSync(path.join(benchDir, 'docs', 'code.md'), '# d\n');
  fs.writeFileSync(path.join(benchDir, 'bench', 'runner.mjs'), '// r\n');
  fs.writeFileSync(path.join(benchDir, 'dist', 'viewer.html'), '<html></html>\n');
  const b = (f) => ({ path: f, blob: hashFile(benchDir, f).blob });
  const manifestPath = path.join(benchDir, 'tamper.v1.json');
  const manifest = {
    kind: 'brickkit-photo-benchmark', schemaVersion: '1.1', id: 'tamper.v1',
    hashAlgorithm: 'sha1-git-blob-lf-v1',
    model: b('m.json'), generator: b('gen.mjs'),
    photos: { manifest: b('m.json'), dir: '.', files: [{ name: 'p.jpg', path: 'p.jpg', blob: hashFile(benchDir, 'p.jpg').blob }] },
    catalog: {
      parts: b('m.json'), partsLdraw: b('m.json'), colors: b('m.json'), interfaces: b('m.json'), ldrawManifest: b('m.json'),
      ldrawRoots: ['catalog/ldraw'], allowLdrawFull: false,
    },
    code: {
      diff: b('src/code.js'), diffProvenance: b('src/code.js'), rollConsensus: b('src/code.js'), externalPhotoMask: b('src/code.js'),
      core: b('src/code.js'), photoConvert: b('src/code.js'), loader: b('src/code.js'),
      ldraw: b('src/code.js'), doorInterface: b('src/code.js'), viewerHtml: b('dist/viewer.html'), blobHash: b('bench/runner.mjs'),
      runner: b('bench/runner.mjs'), test: b('test/code.test.mjs'), implementationDoc: b('docs/code.md'),
    },
    config: {
      nodeMin: '22.13.0', diffMode: 'joint', width: 640, height: 640, threshold: 0.6,
      jointW: { iou: 0.45, aspect: 0.1, color: 0.05, structure: 0.22, rawIou: 0.18 },
      gateProbes: [{ name: 'p', below: { row: { score: 0.1 }, expectPassed: false }, above: [{ row: { score: 0.9 }, expectPassed: true }] }],
    },
    expectation: {
      diff: { minScore: 0.9, minValidPhotos: 1, maxDegraded: 0, requiredPhotoIds: ['p'], requireGate: true },
      catalog: {}, baked: {}, validate: {}, diagnose: {},
    },
    negatives: [{ id: 'neg', model: b('m.json'), flags: ['seam-audit'], expect: { validate: {} } }],
    expectationDigest: '',
    frozen: null,
  };
  manifest.expectationDigest = expectationDigest(manifest);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  writeExpectationAnchor(manifestPath, manifest.expectationDigest);

  const lowered = JSON.parse(JSON.stringify(manifest));
  lowered.expectation.diff.minScore = 0.2;
  lowered.expectationDigest = expectationDigest(lowered);
  fs.writeFileSync(manifestPath, `${JSON.stringify(lowered, null, 2)}\n`);
  assert.throws(
    () => runFreeze(manifestPath, lowered, { reason: 'sneaky threshold drop' }, benchDir),
    /外部锚/,
    'Tampered manifest lowered threshold must fail against external anchor'
  );

  // 2) evaluateStructuralGate single-view veto enforcement
  const gateChiral = evaluateStructuralGate([
    { id: 'front', score: 0.85, silhouetteIoU: 0.85, peripheralIoU: 0.78, structureSim: 0.8, colorSim: 0.9, degraded: false },
    { id: 'top', score: 0.72, silhouetteIoU: 0.70, peripheralIoU: 0.72, positionSim: 0.7, chiralMismatch: true, structureSim: 0.75, colorSim: 0.9, degraded: false },
  ]);
  assert.equal(gateChiral.passed, false, 'chiralMismatch view must trigger single-view structuralGate veto');

  const gatePeriph = evaluateStructuralGate([
    { id: 'front', score: 0.78, silhouetteIoU: 0.68, peripheralIoU: 0.30, positionSim: 0.7, structureSim: 0.75, colorSim: 0.9, degraded: false },
  ]);
  assert.equal(gatePeriph.passed, false, 'peripheralIoU < 0.42 must trigger structuralGate veto');

  // 3) photo-loop command argument injection & session-store path traversal blocked
  assert.throws(() => assertArg('foo\nbar', 'test'), (e) => e instanceof PhotoLoopError && e.code === 'invalid-arg');
  assert.throws(() => assertArg('foo\0bar', 'test'), (e) => e instanceof PhotoLoopError && e.code === 'invalid-arg');
  const sbDir = makeTempDir('t5-sandbox-');
  assert.throws(() => resolveInside(sbDir, '../escape.txt'), (e) => e instanceof SessionError);
  assert.throws(() => resolveInside(sbDir, '..\\..\\etc\\passwd'), (e) => e instanceof SessionError);
});

test('T5-3: Validate --seam-audit --motion-audit deterministically catches all 6 structural/physics defect classes', () => {
  // 1-3) seam-disconnected, vertical-through-seam, cantilever-single-stud via frozen fixture
  const seamFx = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'examples/fixtures/lantern.v10.seam-defects.brick.json'), 'utf8'));
  const seamVal = validate(seamFx, cat, { seamAudit: true, motionAudit: true });
  const seamCodes = new Set(seamVal.warnings.map((w) => w.code));
  assert.ok(seamCodes.has('seam-disconnected'), 'Must detect seam-disconnected');
  assert.ok(seamCodes.has('vertical-through-seam'), 'Must detect vertical-through-seam');
  assert.ok(seamCodes.has('cantilever-single-stud'), 'Must detect cantilever-single-stud');

  // 4) stud-intrusion (tile shifted by 0.5 stud burying brick top studs)
  const studIntrModel = createMinimalModel({
    parts: [
      { id: 'brick', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'tile', part: '3069b', color: 15, at: [0.5, 2, 0], rot: 0, up: '+y', snot: 1, step: 2 },
    ],
  });
  const studVal = validate(studIntrModel, cat, { seamAudit: true, motionAudit: true });
  assert.ok(studVal.warnings.some((w) => w.code === 'stud-intrusion'), 'Must detect stud-intrusion');

  // 5) mech-collision (removable part blocked by lid on extraction path)
  const mechBlockModel = {
    meta: { name: 'mech-collision-test', front: '+z' },
    parts: [
      { id: 'floor', part: '3958', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'lid', part: '3958', color: 4, at: [0, 7, 0], rot: 0, up: '+y', step: 2 },
      { id: 'core', part: '3001', color: 15, at: [1, 1, 1], rot: 0, up: '+y', step: 3 },
    ],
    mechanisms: [{ id: 'lift', type: 'removable', parts: ['core'], offset: [0, 8, 0], evidence: ['e1'] }],
  };
  const mechVal = validate(mechBlockModel, cat, { seamAudit: true, motionAudit: true });
  assert.ok(mechVal.errors.some((e) => e.code === 'mech-collision'), 'Must detect mech-collision');

  // 6) hinge-overconstrained (two non-collinear hinges on one rotating group)
  const overHingeModel = {
    meta: { name: 'hinge-overconstrained-test', front: '+z' },
    parts: [
      { id: 'A1', part: '48336', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'B1', part: '63868', color: 4, at: [0.5, -5.25, 1.1], rot: 180, up: '+z', snot: 0, step: 2 },
      { id: 'A2', part: '48336', color: 4, at: [0, 0, 20], rot: 0, up: '+y', step: 1 },
      { id: 'B2', part: '63868', color: 4, at: [0.5, -5.25, 21.1], rot: 180, up: '+z', snot: 0, step: 2 },
    ],
    mechanisms: [{ id: 'm', type: 'hinge', parts: ['B1', 'B2'], pivot: [1, 1, 1.5], axis: [1, 0, 0], range: [-10, 10], evidence: ['e1'] }],
  };
  const hingeVal = validate(overHingeModel, cat, { seamAudit: true, motionAudit: true });
  assert.ok(hingeVal.errors.some((e) => e.code === 'hinge-overconstrained'), 'Must detect hinge-overconstrained');
});

test('T5-4: Mask binary & session HTTP adversarial payloads rejected (fake PNG, SHA mismatch, all-0/all-1, traversal)', async () => {
  const dir = makeTempDir('t5-mask-adv-');
  const photoBuf = await sharp({
    create: { width: 32, height: 32, channels: 3, background: { r: 220, g: 50, b: 50 } },
  }).png().toBuffer();
  const photoSha = sha256(photoBuf);

  // 1) Fake PNG magic bytes
  const fakePng = path.join(dir, 'fake.png');
  fs.writeFileSync(fakePng, Buffer.from('NOT_A_PNG_FILE_CONTENT'));
  await assert.rejects(
    () => loadExternalPhotoMask(photoBuf, {
      schemaVersion: EXTERNAL_MASK_SCHEMA, file: 'fake.png', sha256: sha256(fs.readFileSync(fakePng)), photoSha256: photoSha,
    }, dir),
    (err) => err instanceof ExternalPhotoMaskError && err.code === 'mask-not-png'
  );

  // 2) Mask SHA-256 mismatch
  const validArr = new Uint8Array(32 * 32);
  for (let y = 8; y < 24; y++) for (let x = 8; x < 24; x++) validArr[y * 32 + x] = 1;
  const realMask = encodeBinaryPngBuffer(validArr, 32, 32);
  const realMaskFile = path.join(dir, 'real.mask.png');
  fs.writeFileSync(realMaskFile, realMask);
  await assert.rejects(
    () => loadExternalPhotoMask(photoBuf, {
      file: 'real.mask.png', sha256: '0'.repeat(64), photoSha256: photoSha,
    }, dir),
    (err) => err instanceof ExternalPhotoMaskError && err.code === 'mask-hash-mismatch'
  );

  // 3) Photo SHA-256 mismatch
  await assert.rejects(
    () => loadExternalPhotoMask(photoBuf, {
      file: 'real.mask.png', sha256: sha256(realMask), photoSha256: 'f'.repeat(64),
    }, dir),
    (err) => err instanceof ExternalPhotoMaskError && err.code === 'photo-hash-mismatch'
  );

  // 4) Degenerate all-0 and all-1 masks rejected
  const emptyMaskFile = path.join(dir, 'empty.mask.png');
  const emptyBuf = encodeBinaryPngBuffer(new Uint8Array(32 * 32).fill(0), 32, 32);
  fs.writeFileSync(emptyMaskFile, emptyBuf);
  await assert.rejects(
    () => loadExternalPhotoMask(photoBuf, {
      file: 'empty.mask.png', sha256: sha256(emptyBuf), photoSha256: photoSha,
    }, dir),
    (err) => err instanceof ExternalPhotoMaskError && err.code === 'empty-mask'
  );

  const fullMaskFile = path.join(dir, 'full.mask.png');
  const fullBuf = encodeBinaryPngBuffer(new Uint8Array(32 * 32).fill(1), 32, 32);
  fs.writeFileSync(fullMaskFile, fullBuf);
  await assert.rejects(
    () => loadExternalPhotoMask(photoBuf, {
      file: 'full.mask.png', sha256: sha256(fullBuf), photoSha256: photoSha,
    }, dir),
    (err) => err instanceof ExternalPhotoMaskError && err.code === 'full-frame-mask'
  );

  // 5) Live HTTP server rejects bogus mask PNG and encoded path traversal
  const srvRoot = makeTempDir('t5-srv-');
  const app = createSessionServer({ root: srvRoot, sessionId: 't5-adv', executors: {}, pollIntervalMs: 0, log: quietLog });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  try {
    app.store.writeModel({ meta: { name: 't5' }, parts: [] });
    app.store.savePhoto({ name: 'p.png', bytes: photoBuf });

    const badPost = await fetch(`${baseUrl}/api/photos/p.png/mask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ photoFile: 'p.png', pngBase64: Buffer.from('FAKE_PNG').toString('base64') }),
    });
    assert.equal(badPost.status, 400, 'HTTP mask upload with invalid PNG must return 400');

    const travGet = await fetch(`${baseUrl}/masks/..%2Fmodel.brick.json`);
    assert.ok(travGet.status >= 400 && travGet.status < 500, `Path traversal /masks/.. must be blocked (got ${travGet.status})`);
  } finally {
    await new Promise((r) => app.server.close(r));
    app.tasks?.close?.();
  }
});
