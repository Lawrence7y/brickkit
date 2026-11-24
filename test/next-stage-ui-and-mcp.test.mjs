import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { comparePhotoAndModel } from '../src/viewer/photo-workbench.js';
import { buildModelGrillRound, createReviewWizard } from '../src/viewer/review-wizard.js';
import { discoverModelJointDiagnostics } from '../src/editor/assembly/joint-panel.js';
import { computeMultiBoxViewProfiles, buildPartDescriptorIndex } from '../src/core/identify-part.js';
import { runPlaybookSuiteBenchmark } from '../tools/bench-model-tiers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

test('Next-Stage 1: 31062-bird.brick.json passes validate --seam-audit --motion-audit with 0 errors and 0 warnings', () => {
  const model = readJSON('examples/31062-bird.brick.json');
  assert.equal(model.parts.length, 107, 'BOM part count must stay 107');
  const res = validate(model, CAT, { seamAudit: true, motionAudit: true });
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.warnings, [], `Expected zero warnings, got: ${JSON.stringify(res.warnings)}`);
});

test('Next-Stage 2a: photo-workbench comparePhotoAndModel computes 3x3 regionalFit with 9 regions & meanEdgeSim', () => {
  const w = 64, h = 64;
  const makeFrame = (splitY) => {
    const mask = new Uint8Array(w * h);
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 10; y < 54; y++) {
      for (let x = 10; x < 54; x++) {
        const i = y * w + x;
        mask[i] = 1;
        const isTop = y < splitY;
        rgba[i * 4] = isTop ? 220 : 30;
        rgba[i * 4 + 1] = isTop ? 180 : 90;
        rgba[i * 4 + 2] = isTop ? 20 : 190;
        rgba[i * 4 + 3] = 255;
      }
    }
    return { mask, rgba, w, h };
  };

  const photo = makeFrame(26);
  const model = makeFrame(36);
  const res = comparePhotoAndModel(photo, model);
  assert.ok(res.regionalFit?.ok, 'regionalFit should succeed when rgba & mask are present');
  assert.equal(res.regionalFit.regions.length, 9);
  const names = res.regionalFit.regions.map((r) => r.name);
  assert.ok(names.includes('top-left') && names.includes('center') && names.includes('bottom-right'));
  assert.equal(typeof res.regionalFit.overallInternalEdgeSim, 'number');
  assert.equal(typeof res.regionalFit.overallColorAgreement, 'number');
});

test('Next-Stage 2b: review-wizard Grill-Me buildModelGrillRound & answerGrillQuestion lock user-confirmed facts', () => {
  const draft = {
    format: 'brickbuild',
    version: '0.3',
    meta: { name: 'grill-ui-test', front: '+z' },
    parts: [
      {
        id: 'p_ambig',
        part: '3001',
        color: 14,
        at: [0, 0, 0],
        rot: 0,
        step: 1,
        status: 'uncertain',
        alternatives: [{ part: '3002', color: 14, reason: 'depth could be 2x3' }],
        evidence: ['front_0'],
      },
      {
        id: 'p_inf',
        part: '3004',
        color: 71,
        at: [0, 3, 0],
        rot: 0,
        step: 2,
        status: 'inferred',
        note: 'hidden spine support',
      },
    ],
    steps: [{ n: 1 }, { n: 2 }],
  };

  const round = buildModelGrillRound(draft, { maxQuestions: 3, round: 1 });
  assert.ok(round.questions.length >= 2);
  assert.equal(round.schema, 'brickkit-grill/1');

  let snapshot = structuredClone(draft);
  const store = {
    modelSnapshot: () => snapshot,
    getSnapshot: () => ({ name: 'grill-ui-test' }),
    commitTransaction: ({ ops }) => {
      for (const op of ops) {
        if (op.op === 'review-part') {
          const p = snapshot.parts.find((x) => x.id === op.id);
          if (p) {
            p.status = op.status;
            p.reviewed = op.reviewed;
            if (op.alt?.part) p.part = op.alt.part;
          }
        }
      }
      return { ok: true };
    },
  };
  const noopScene = { load: () => {}, setSelection: () => {}, setIsolate: () => {} };
  const wizard = createReviewWizard({ cat: CAT, documentStore: store, modelScene: noopScene });

  const ans = wizard.answerGrillQuestion({
    id: 'grill:ab:p_ambig',
    action: 'choose',
    optionId: 'alt:0',
    by: 'test-reviewer',
  });
  assert.equal(ans.ok, true);
  assert.ok(wizard.getLockedFacts().some((f) => f.key === 'part:p_ambig' && f.authority === 'user-confirmed'));

  const exported = wizard.exportModel({ triggerDownload: false });
  assert.ok(exported.model);
  assert.ok(Array.isArray(exported.model.meta.lockedFacts) && exported.model.meta.lockedFacts.length >= 1);
  assert.equal(exported.model.meta.lockedFacts[0].authority, 'user-confirmed');
});

test('Next-Stage 2c: joint-panel discoverModelJointDiagnostics discovers movable joints on mecha.brick.json', () => {
  const mecha = readJSON('examples/mecha.brick.json');
  const diag = discoverModelJointDiagnostics(mecha, CAT);
  assert.equal(diag.ok, true);
  assert.ok(diag.hingeAxes.length >= 1 || diag.candidates.length >= 1, 'should discover joint candidates on mecha');
  assert.ok(Array.isArray(diag.rigidLocks));
});

test('Next-Stage 3a: identify-part computeMultiBoxViewProfiles differentiates arch/slope/bracket from solid brick across 4609-part catalog', () => {
  const archProf = computeMultiBoxViewProfiles('3659', CAT.parts['3659']);
  const slopeProf = computeMultiBoxViewProfiles('3039', CAT.parts['3039']);
  const bracketProf = computeMultiBoxViewProfiles('99780', CAT.parts['99780']);
  const brickProf = computeMultiBoxViewProfiles('3001', CAT.parts['3001']);

  assert.ok(archProf && slopeProf && bracketProf && brickProf);
  assert.ok(archProf.front.bottomHollowRatio > brickProf.front.bottomHollowRatio, 'arch front should expose bottom hollow');
  assert.ok(slopeProf.side.topWidthRatio < slopeProf.side.botWidthRatio, 'slope side should taper toward top');
  assert.ok(bracketProf.side.fill < brickProf.side.fill, 'bracket side fill should be lower than solid brick');

  const idx = buildPartDescriptorIndex(CAT);
  assert.ok(idx.length >= 4500);
  const sampleArch = idx.find((e) => e.part === '3659');
  assert.ok(sampleArch?.boxProfile?.front?.bottomHollowRatio > 0.2);
});

test('Next-Stage 3b: runPlaybookSuiteBenchmark runs all 4 MCP samples within budget', async () => {
  const suite = await runPlaybookSuiteBenchmark({ maxCallsPerSample: 10, maxTimeMs: 60000 });
  assert.equal(suite.ok, true);
  assert.equal(suite.budgetOk, true);
  assert.equal(suite.validatePassRate, 1);
  assert.equal(suite.samples.length, 4);
  assert.ok(suite.mechanismsDiscoveredTotal > 0);
  assert.ok(suite.grillQuestionsTotal > 0);
});
