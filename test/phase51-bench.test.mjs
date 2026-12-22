import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SCENARIO_IDS,
  SUITES,
  REQUIRED_KINDS,
  VIEWS,
  buildFixtureModels,
  extractConnectionGraph,
  runBenchmark,
} from '../tools/bench-global-assembly.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BENCH_CLI = path.join(ROOT, 'tools/bench-global-assembly.mjs');

describe('Phase 51E: global assembly synthetic control benchmark', () => {
  it('defines >= 8 scenarios covering both BOM/photo modes and every required kind', () => {
    assert.ok(SCENARIO_IDS.length >= 8, `expected >= 8 scenarios, got ${SCENARIO_IDS.length}`);
    assert.ok(VIEWS.length >= 6, `expected >= 6 neutral views, got ${VIEWS.length}`);
    for (const v of VIEWS) {
      assert.match(v.id, /^v\d{2}$/, `view id must be neutral: ${v.id}`);
    }

    const kinds = new Set();
    const modes = new Set();
    for (const id of SCENARIO_IDS) {
      const built = buildFixtureModels(id);
      assert.equal(built.baselineCheck.ok, true, `${id} baseline must pass STRICT_OPTS`);
      assert.equal(built.truthCheck.ok, true, `${id} truth must pass STRICT_OPTS`);
      assert.equal(built.baselineCheck.errors.length, 0, `${id} baseline has validation errors`);
      assert.equal(built.truthCheck.errors.length, 0, `${id} truth has validation errors`);
      kinds.add(built.scenario.kind);
      modes.add(built.scenario.mode);
    }
    for (const required of REQUIRED_KINDS) {
      assert.ok(kinds.has(required), `missing required scenario kind: ${required}`);
    }
    assert.ok(modes.has('bom'), 'must cover bom mode');
    assert.ok(modes.has('photo'), 'must cover photo mode');
    assert.ok(SUITES.quick.length > 0 && SUITES.full.length === SCENARIO_IDS.length);
  });

  it('constructs real pose and connector-graph contrasts including legal Technic pin->axle', () => {
    const transBom = buildFixtureModels('translationBom');
    assert.equal(transBom.scenario.mode, 'bom');
    assert.notDeepEqual(
      transBom.baseline.parts.find((p) => p.id === 'slotB').at,
      transBom.truth.parts.find((p) => p.id === 'slotB').at,
    );

    const rotPhoto = buildFixtureModels('rotationPhoto');
    assert.equal(rotPhoto.scenario.mode, 'photo');
    assert.notEqual(
      rotPhoto.baseline.parts.find((p) => p.id === 'slotB').rot ?? 0,
      rotPhoto.truth.parts.find((p) => p.id === 'slotB').rot ?? 0,
    );

    const wrongConn = buildFixtureModels('wrongConnection');
    const wcBaseEdges = extractConnectionGraph(wrongConn.baseline);
    const wcTruthEdges = extractConnectionGraph(wrongConn.truth);
    assert.ok(wcBaseEdges.some((e) => (e.a === 'cap' && e.b === 'railS') || (e.a === 'railS' && e.b === 'cap')));
    assert.ok(wcTruthEdges.some((e) => (e.a === 'cap' && e.b === 'postA') || (e.a === 'postA' && e.b === 'cap')));

    const tech = buildFixtureModels('technicLegal');
    const techBaseEdges = extractConnectionGraph(tech.baseline);
    const techTruthEdges = extractConnectionGraph(tech.truth);
    assert.ok(techBaseEdges.some((e) => e.kind === 'pin->axle'), 'technic baseline must have real pin->axle edge');
    assert.ok(techTruthEdges.some((e) => e.kind === 'pin->axle'), 'technic truth must have real pin->axle edge');

    const miss = buildFixtureModels('missingPart');
    assert.equal(miss.truth.parts.length - miss.baseline.parts.length, 1);

    const extra = buildFixtureModels('extraPart');
    assert.equal(extra.baseline.parts.length - extra.truth.parts.length, 1);

    const nc = buildFixtureModels('noChange');
    assert.deepEqual(
      nc.baseline.parts.map((p) => ({ id: p.id, part: p.part, color: p.color, at: p.at, rot: p.rot ?? 0 })),
      nc.truth.parts.map((p) => ({ id: p.id, part: p.part, color: p.color, at: p.at, rot: p.rot ?? 0 })),
    );

    const amb = buildFixtureModels('ambiguousAbstain');
    assert.equal(amb.scenario.expectedAbstention, true);
  });

  it('builds SHA-bound neutral synthetic multi-view fixtures with honest pending-integration or real CLI checks', async () => {
    const report = await runBenchmark({ suite: 'full', maxTrials: 32 });
    assert.equal(report.synthetic, true);
    assert.equal(report.experiment.noTruthHint, true);
    assert.equal(report.experiment.noCandidateHint, true);
    assert.equal(report.experiment.noTargetHint, true);
    assert.equal(report.experiment.noFilenameAnswers, true);
    assert.equal(report.experiment.viewsPerScenario, VIEWS.length);
    assert.ok(report.disclaimer.includes('SYNTHETIC'));

    assert.equal(report.summary.totalCases, SCENARIO_IDS.length);
    assert.equal(report.summary.allFixturesStrictValid, true);
    assert.equal(report.summary.allShaBindingsOk, true);
    assert.equal(report.summary.allFilenamesNeutral, true);
    assert.ok(report.summary.bomCases >= 1);
    assert.ok(report.summary.photoCases >= 1);

    // Report JSON must never leak absolute repo, tmpdir, or drive paths.
    const jsonText = JSON.stringify(report);
    const escapedRoot = JSON.stringify(ROOT).slice(1, -1);
    const escapedTmp = JSON.stringify(os.tmpdir()).slice(1, -1);
    assert.ok(!jsonText.includes(escapedRoot), 'report must not leak repository absolute path');
    assert.ok(!jsonText.includes(escapedTmp), 'report must not leak OS tmpdir path');
    assert.ok(!/[A-Za-z]:\\\\/.test(jsonText), 'report must not leak drive-absolute paths');

    const byId = new Map(report.scenarios.map((s) => [s.id, s]));
    assert.equal(byId.get('translationBom').expectedDelta.translatedParts, 1);
    assert.equal(byId.get('translationPhoto').expectedDelta.translatedParts, 1);
    assert.equal(byId.get('rotationBom').expectedDelta.rotatedParts, 1);
    assert.equal(byId.get('rotationPhoto').expectedDelta.rotatedParts, 1);
    assert.ok(byId.get('wrongConnection').expectedDelta.edgeDiffCount >= 2);
    assert.equal(byId.get('technicLegal').expectedDelta.hasTechnicPinAxleEdge, true);
    assert.equal(byId.get('missingPart').expectedDelta.missingParts, 1);
    assert.equal(byId.get('extraPart').expectedDelta.extraParts, 1);
    assert.equal(byId.get('noChange').expectedDelta.translatedParts, 0);
    assert.equal(byId.get('noChange').expectedDelta.rotatedParts, 0);
    assert.equal(byId.get('noChange').expectedDelta.edgeDiffCount, 0);

    for (const s of report.scenarios) {
      assert.equal(s.photos.count, VIEWS.length);
      assert.equal(s.photos.bindingOk, true);
      assert.equal(s.photos.filenamesNeutral, true);
      assert.equal(s.photos.maskPathsRelative, true, `${s.id}: mask paths must be relative inside --dir`);
      for (const b of s.photos.shaBindings) {
        assert.equal(b.photoShaMatchesFile, true);
        assert.equal(b.maskShaMatchesFile, true);
        assert.equal(b.maskPhotoShaMatchesPhoto, true);
        assert.equal(b.maskRelativeInsideDir, true);
      }
      assert.equal(s.inputs.noTruthPassed, true);
      assert.equal(s.inputs.noCandidateHintPassed, true);
      assert.equal(s.inputs.noTargetHintPassed, true);
      assert.equal(s.inputs.noFilenameAnswer, true);
      if (s.mode === 'photo') {
        assert.equal(s.inputs.bomPartNumbersCount, 0);
      }
    }

    if (!report.available) {
      assert.equal(report.status, 'pending-integration');
      assert.equal(report.summary.pendingCases, SCENARIO_IDS.length);
      assert.equal(report.pendingRetests.length, SCENARIO_IDS.length);
      for (const s of report.scenarios) {
        assert.equal(s.status, 'pending-integration');
        assert.equal(s.cli, null, 'must not fabricate D CLI output');
        assert.equal(s.scores, null, 'must not fabricate D score output');
        assert.equal(s.abstention, null, 'must not fabricate abstention decision');
      }
    } else {
      assert.equal(report.summary.pendingCases, 0);
      assert.equal(report.pendingRetests.length, 0);
      for (const s of report.scenarios) {
        assert.ok(s.status === 'ran' || s.status === 'failed');
        assert.equal(s.cli.unchangedOnDisk, true);
        assert.equal(s.safety.identityAccepted, false);
        assert.equal(s.safety.applied, 0);
        assert.deepEqual(s.safety.pathLeaks, []);
      }
    }
  });

  it('supports CLI execution and rejects invalid arguments with exit 2', () => {
    const ok = spawnSync(process.execPath, [BENCH_CLI, '--suite', 'quick', '--max-trials', '16'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 180000,
      windowsHide: true,
    });
    assert.equal(ok.status, 0, ok.stderr);
    const json = JSON.parse((ok.stdout || '').trim());
    assert.equal(json.suite, 'quick');
    assert.equal(json.synthetic, true);
    assert.equal(json.summary.totalCases, SUITES.quick.length);
    assert.equal(json.summary.allFixturesStrictValid, true);
    assert.equal(json.summary.allShaBindingsOk, true);
    assert.equal(json.summary.allFilenamesNeutral, true);

    const bad = spawnSync(process.execPath, [BENCH_CLI, '--suite', 'bogus'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
    assert.equal(bad.status, 2);
  });
});
