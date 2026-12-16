// Phase 33 follow-up — lock in the scaffold step-planner scope.
//
// Two contracts, tested without photos by feeding generateScaffoldCode a diagnosis
// whose visual-hull parts already carry explicit fitted steps:
//   1. A plain fresh >2 photo fit and a template build still auto-plan with
//      b.autoStep({ guide: true }); 1-2 part fits keep the old script.
//   2. A partAccurate fitted build (incl. localSearch/structureSearch accepted-zero
//      and a selected hypothesis) must replay the exact fitted steps: no guide, and
//      VISUAL_HULL_PARTS keeps each original step verbatim.
// Explicit false is the same as omission because the MCP layer only forwards true.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateScaffoldCode } from '../src/core/convert/scaffold-plan.js';
import { loadRepoCatalog } from '../src/core/builder/catalog-source.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = loadRepoCatalog(ROOT);

const GUIDE_LINE = 'const guide = b.autoStep({ guide: true });';

/** n parts with explicit, non-layer steps so renumbering is observable in the script. */
function fittedDiagnosis(n, { partAccurate = false, search = null } = {}) {
  const parts = Array.from({ length: n }, (_, i) => ({
    id: 'p' + String(i + 1).padStart(3, '0'),
    part: '3001',
    color: 71,
    at: [i * 2, Math.floor(i / 2), 0],
    rot: 0,
    step: 7 + i, // deliberately not y+1, so guide renumbering is detectable
  }));
  const stats = { totalParts: n };
  if (partAccurate) {
    stats.partAccurate = {
      ...(search === 'local' ? { observationPriors: { search: { accepted: 0 } } } : {}),
      ...(search === 'structure' ? { structureSearch: { accepted: 0 } } : {}),
      ...(search === 'hypothesis' ? { hypotheses: { selectedId: 'abc123' } } : {}),
    };
  }
  return {
    solvedDimensions: { xStuds: 8, yPlates: 6, zStuds: 4 },
    visualHull: { enabled: true, parts, stats },
  };
}

function codeFor(diagnosis, opts = {}) {
  return generateScaffoldCode(diagnosis, {
    catalog, name: 'phase33-replay', outRel: 'out/phase33-replay.brick.json',
    generatedAt: '2026-01-01T00:00:00.000Z', ...opts,
  });
}

/** Extract the emitted VISUAL_HULL_PARTS array from generated code. */
function emittedParts(code) {
  const match = code.match(/const VISUAL_HULL_PARTS = (\[.*?\]);\n/s);
  assert.ok(match, 'generated script must emit a VISUAL_HULL_PARTS array');
  return JSON.parse(match[1]);
}

test('plain fresh photo fit >2 parts still emits the guide planner', () => {
  const code = codeFor(fittedDiagnosis(3));
  assert.match(code, /const guide = b\.autoStep\(\{ guide: true \}\);/,
    'ordinary new photo fit >2 parts must get guide planning');
  assert.match(code, /guide\.steps, guideFallback: guide\.guideFallback, warnings: guide\.warnings/,
    'guide stdout fields must stay inline when guide is emitted');
});

test('template build (no visual hull) still emits the guide planner', () => {
  const code = codeFor({ solvedDimensions: { xStuds: 4, yPlates: 9, zStuds: 4 } });
  assert.match(code, /const guide = b\.autoStep\(\{ guide: true \}\);/,
    'template builds must keep the guide default');
});

test('tiny fitted builds (1-2 parts) keep their original script, no guide', () => {
  for (const n of [1, 2]) {
    const code = codeFor(fittedDiagnosis(n, { partAccurate: true }));
    assert.ok(!code.includes(GUIDE_LINE), `${n}-part fitted build must not get guide`);
    assert.match(code, /steps: stepNo/, `${n}-part fitted build must report stepNo`);
  }
});

test('partAccurate fitted build preserves exact fitted steps, no guide', () => {
  const diagnosis = fittedDiagnosis(3, { partAccurate: true });
  const code = codeFor(diagnosis, { partAccurate: true });
  assert.ok(!code.includes(GUIDE_LINE), 'partAccurate fitted build must not re-plan steps');
  assert.match(code, /steps: stepNo/, 'non-guide path must report stepNo');
  const emitted = emittedParts(code);
  assert.deepEqual(emitted.map((p) => p.step), [7, 8, 9],
    'VISUAL_HULL_PARTS must carry the fitted steps verbatim');
});

test('accepted-zero replay modes preserve fitted steps, no guide', () => {
  const cases = [
    ['local', { localSearch: true }],
    ['structure', { structureSearch: true }],
    ['hypothesis', { multiHypothesis: true }],
  ];
  for (const [search, opts] of cases) {
    const diagnosis = fittedDiagnosis(3, { partAccurate: true, search });
    const code = codeFor(diagnosis, { partAccurate: true, ...opts });
    assert.ok(!code.includes(GUIDE_LINE), `${search} accepted-zero replay must not re-plan steps`);
    assert.deepEqual(emittedParts(code).map((p) => p.step), [7, 8, 9],
      `${search} accepted-zero replay must keep fitted steps verbatim`);
  }
});

test('explicit false flags equal omission: identical scaffold bytes', () => {
  const diagnosis = fittedDiagnosis(3);
  const omitted = codeFor(diagnosis);
  const explicitFalse = codeFor(diagnosis, { partAccurate: false, localSearch: false, structureSearch: false, multiHypothesis: false });
  assert.equal(explicitFalse, omitted,
    'explicit false and omitted flags must produce byte-identical scaffold code');
});
