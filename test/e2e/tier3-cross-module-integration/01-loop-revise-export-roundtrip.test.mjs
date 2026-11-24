// test/e2e/tier3-cross-module-integration/01-loop-revise-export-roundtrip.test.mjs
// Tier 3 Cross-Module E2E Integration:
//   - T3-1: createBuilder -> partitionModelModules -> adjustCantileverSpan (+/-) -> reviseFromDiagnosis
//           -> checkObservations -> CLI export --geom ldraw -> headless Chromium/Edge __geomStat & BOM check
//   - T3-2: createSessionStore -> createTaskManager + createPhotoLoopExecutors (photo-validate -> artifact)
//           -> stale-input detection when model changes between enqueue and runTask

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { chromium } from 'playwright';

import { REPO_ROOT, runBrickkit } from '../helpers/cli.mjs';
import { cleanupAllTempDirs, makeTempDir } from '../helpers/fixtures.mjs';
import { assertJsonSuccess } from '../helpers/assertions.mjs';
import { createBuilder } from '../../../src/core/builder.js';
import { mergeCatalogParts, validate, bom } from '../../../src/core/core.js';
import {
  partitionModelModules,
  adjustCantileverSpan,
  reviseFromDiagnosis,
} from '../../../src/core/photo-revise.js';
import { checkObservations } from '../../../src/core/observations.js';
import { createSessionStore } from '../../../src/core/session-store.js';
import { createTaskManager } from '../../../src/core/session-tasks.js';
import { createPhotoLoopExecutors } from '../../../tools/photo-loop-executors.mjs';

const chromeExe = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));

const curated = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts.json'), 'utf8')).parts;
const ext = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts;
const colors = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/colors.json'), 'utf8')).colors;
const mergedCatalog = { parts: mergeCatalogParts(ext, curated), colors };

after(() => {
  cleanupAllTempDirs();
});

async function writePng(filePath, rgb = [200, 40, 40]) {
  const w = 160, h = 160;
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 3;
      const inside = x >= 40 && x < 120 && y >= 30 && y < 130;
      raw[idx] = inside ? rgb[0] : 245;
      raw[idx + 1] = inside ? rgb[1] : 245;
      raw[idx + 2] = inside ? rgb[2] : 245;
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toFile(filePath);
}

test('T3-1: Multi-module builder -> partition -> adjustCantileverSpan -> revise -> observations -> ldraw HTML runtime parity', { skip: !chromeExe && 'Chrome/Edge required' }, async () => {
  const dir = makeTempDir('t3-roundtrip-');
  const bClean = createBuilder({ catalog: mergedCatalog, meta: { name: 't3-bridge-clean', front: '+z' } });
  bClean.add('3001', 4, { at: [0, 0, 0], rot: 0, step: 1, module: 'tower_stack' });
  bClean.add('3001', 4, { at: [0, 0, 2], rot: 0, step: 1, module: 'tower_stack' });
  bClean.add('3001', 4, { at: [0, 3, 0], rot: 90, step: 2, module: 'tower_stack' });
  bClean.add('3001', 4, { at: [2, 3, 0], rot: 90, step: 2, module: 'tower_stack' });
  const armNeg = bClean.add('3622', 14, { at: [-1, 6, 0], rot: 0, step: 3, module: 'tower_stack' }); // 1x3 protruding -1 on X (2 studs overlap on [0..2])
  const armPos = bClean.add('3622', 14, { at: [2, 6, 1], rot: 0, step: 3, module: 'tower_stack' }); // 1x3 protruding +1 on X
  // Top lock bricks bridging arms to core
  bClean.add('3001', 15, { at: [0, 9, 0], rot: 90, step: 4, module: 'tower_stack' });
  bClean.add('3001', 15, { at: [2, 9, 0], rot: 90, step: 4, module: 'tower_stack' });
  // SNOT sensitive armor attached cleanly onto top core front face (+y stepped)
  const snotTile = bClean.add('87087', 71, { at: [0, 12, 0], rot: 0, step: 5, module: 'side_armor' });
  bClean.attachSnotCladding(snotTile.id, [{ part: '3024', color: 4, step: 6 }], { module: 'side_armor' });
  bClean.assert();

  let model = bClean.model();
  const baseVal = validate(model, mergedCatalog, { seamAudit: true, motionAudit: true });
  assert.equal(baseVal.ok, true, `Baseline model must validate: ${JSON.stringify(baseVal.errors)}`);
  assert.deepEqual(baseVal.warnings, [], `Baseline model warnings must be empty: ${JSON.stringify(baseVal.warnings)}`);

  // 1) Module isolation check
  const partInfo = partitionModelModules(model);
  assert.ok(partInfo.sensitiveModules.includes('side_armor'), 'SNOT module must be classified as sensitive');
  assert.ok(partInfo.stackModules.includes('tower_stack'), 'Stack module must be classified as safe stack');
  assert.ok(partInfo.sensitivePartIds.includes(snotTile.id));
  assert.ok(partInfo.stackPartIds.includes(armNeg.id));

  // 2) Negative-side cantilever extension via adjustCantileverSpan (+1 stud outwards to -2)
  const extRes = adjustCantileverSpan(model, mergedCatalog, armNeg.id, 1);
  assert.equal(extRes.ok, true, `Negative cantilever extension should succeed: ${extRes.detail || extRes.reason}`);
  assert.equal(extRes.toPart, '3010', '3622 (1x3) extended by +1 must become 3010 (1x4)');
  assert.ok(extRes.toAt[0] < extRes.fromAt[0], 'Negative-side extension must shift minimum X coordinate outward');
  model = extRes.model;

  // Positive-side extension via adjustCantileverSpan (+1 stud outwards to +3)
  const extPosRes = adjustCantileverSpan(model, mergedCatalog, armPos.id, 1);
  assert.equal(extPosRes.ok, true, `Positive cantilever extension should succeed: ${extPosRes.detail || extPosRes.reason}`);
  assert.equal(extPosRes.toPart, '3010');
  model = extPosRes.model;

  // 3) reviseFromDiagnosis updates safe stack color while isolating sensitive module
  const targetColorId = 1; // LDraw Blue
  const fakeDiag = {
    layerProfile: [
      { band: 1, yPlates: [0, 3], widthStuds: 4, colorClass: 'blue', ldrawColor: targetColorId },
    ],
    prescriptions: [
      {
        priority: 'high',
        layerRange: [0, 3],
        issue: 'color mismatch on base layer',
        missingColors: ['blue'],
      },
    ],
  };
  const fakeDiffReport = {
    photos: [
      {
        id: 'front',
        score: 0.72,
        structuralGate: { passed: true },
        attribution: { colorMismatchParts: [{ id: model.parts[0].id, part: '3001', count: 1, targetColor: targetColorId }] },
      },
    ],
  };
  const revRes = reviseFromDiagnosis(model, fakeDiag, mergedCatalog, {
    isolateSafeModules: true,
    diffReport: fakeDiffReport,
    targetColors: {},
  });
  assert.ok(['applied', 'partial', 'no-action'].includes(revRes.status), `Unexpected revise status: ${revRes.status}`);
  if (revRes.changed > 0) {
    model = revRes.model;
  }
  const snotAfter = model.parts.find((p) => p.id === snotTile.id);
  assert.equal(snotAfter.color, 71, 'Sensitive SNOT module color must stay protected under isolateSafeModules');

  const finalVal = validate(model, mergedCatalog, { seamAudit: true, motionAudit: true });
  assert.equal(finalVal.ok, true);

  // 4) Observation inventory check against revised model (covering all part/color classes)
  const obsSet = {
    format: 'brickbuild-observations',
    inventory: [
      { feature: 'core-red', part: '3001', color: 4, min: 4, max: 4 },
      { feature: 'cap-white', part: '3001', color: 15, min: 2, max: 2 },
      { feature: 'arms', part: '3010', color: 14, min: 2, max: 2 },
      { feature: 'snot-core', part: '87087', color: 71, min: 1, max: 1 },
      { feature: 'armor-plate', part: '3024', color: 4, min: 1, max: 1 },
    ],
  };
  const obsRes = checkObservations(obsSet, model, mergedCatalog);
  assert.equal(obsRes.ok, true, `Observations must pass after revision: ${JSON.stringify(obsRes.errors)}`);
  assert.equal(obsRes.stats.missing, 0);

  // 5) Export --geom ldraw and verify Playwright DOM + WebGL runtime parity
  const modelPath = path.join(dir, 'revised.brick.json');
  fs.writeFileSync(modelPath, JSON.stringify(model, null, 2));
  const viewerHtml = path.join(dir, 'revised.ldraw.viewer.html');
  const expRes = runBrickkit('export', [modelPath, '-o', viewerHtml, '--geom', 'ldraw']);
  assertJsonSuccess(expRes);
  assert.equal(expRes.json.noDat, 0);

  const bomTotal = bom(model, mergedCatalog).reduce((s, r) => s + r.qty, 0);
  assert.equal(bomTotal, model.parts.length);

  const browser = await chromium.launch({
    executablePath: chromeExe,
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--allow-file-access-from-files'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 960, height: 720 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.goto(pathToFileURL(viewerHtml).href);
    await page.waitForFunction(() => window.brickkit?.state?.objs && window.__geomStat, null, { timeout: 60000 });
    const stats = await page.evaluate(() => ({
      geomStat: window.__geomStat,
      objCount: window.brickkit.state.objs.length,
    }));
    assert.deepEqual(pageErrors, [], `Viewer loaded from export must have zero pageerrors: ${pageErrors.join('; ')}`);
    assert.equal(stats.geomStat.fallback, 0, 'Baked LDraw export must have 0 fallback parts');
    assert.ok(stats.geomStat.ldraw > 0, 'Baked LDraw export must load LDraw meshes');
    assert.equal(stats.objCount, bomTotal, 'Rendered scene object count must equal BOM total');
  } finally {
    await browser.close();
  }
});

test('T3-2: Photo session store + task manager + photo-loop-executors runs validate and enforces stale-input guard', async () => {
  const workRoot = makeTempDir('t3-session-root-');
  const store = createSessionStore({ root: workRoot, sessionId: 't3-loop-session' });
  const executors = createPhotoLoopExecutors();
  const tasks = createTaskManager({ store, executors });

  try {
    // Seed valid interlocked model
    const b = createBuilder({ catalog: mergedCatalog, meta: { name: 't3-loop-model', front: '+z' } });
    b.add('3001', 4, { at: [0, 0, 0], rot: 0, step: 1 });
    b.add('3001', 14, { at: [0, 3, 0], rot: 0, step: 2 });
    b.assert();
    store.writeModel(b.model());

    // Upload 1 valid photo via savePhoto + manifest
    const tmpPhoto = path.join(workRoot, 'seed-front.png');
    await writePng(tmpPhoto, [190, 35, 35]);
    store.savePhoto({ name: 'front.png', bytes: fs.readFileSync(tmpPhoto) });
    fs.writeFileSync(path.join(store.paths.sessionDir, 'photos.json'), JSON.stringify({
      meta: { model: 't3-loop-model' },
      photos: [{ id: 'front', file: 'front.png', azimuth: 0, elevation: 0, roll: 0, kind: 'exterior' }],
    }, null, 2));

    // Enqueue and run photo-validate
    const enq1 = tasks.enqueue({ kind: 'photo-validate', idempotencyKey: 'val-1' });
    assert.ok(enq1.task.id);
    const run1 = await tasks.runTask(enq1.task.id);
    assert.equal(run1.status, 'ok', `photo-validate task must finish ok, got: ${JSON.stringify(run1.error)}`);
    const artifacts = store.listArtifacts();
    assert.ok(artifacts.length >= 1 && artifacts.every((a) => a.stale === false));

    // Mutate model AFTER enqueue to verify stale-input fail-closed behavior
    const enq2 = tasks.enqueue({ kind: 'photo-validate', idempotencyKey: 'val-2' });
    b.add('3004', 15, { at: [0, 6, 0], rot: 0, step: 3 });
    store.writeModel(b.model());

    const run2 = await tasks.runTask(enq2.task.id);
    assert.equal(run2.status, 'stale', 'Mutated model version must mark queued task as stale');
    assert.equal(run2.error?.code, 'stale-input');
  } finally {
    tasks.close();
  }
});
