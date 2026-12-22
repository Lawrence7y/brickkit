import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SCENARIO_IDS,
  buildFixtureModels,
  runBenchmark,
} from '../tools/bench-visual-parts.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BENCH_CLI = path.join(ROOT, 'tools/bench-visual-parts.mjs');

describe('Phase 50E: visual parts synthetic control benchmark', () => {
  it('defines all six required control scenarios with strict-valid builder models', () => {
    assert.deepEqual(
      [...SCENARIO_IDS].sort(),
      ['duplicateInstances', 'extraPart', 'missingPart', 'noChange', 'wrongColor', 'wrongPart'],
    );
    for (const id of SCENARIO_IDS) {
      const built = buildFixtureModels(id);
      assert.equal(built.baselineCheck.ok, true, `${id} baseline must pass STRICT_OPTS`);
      assert.equal(built.truthCheck.ok, true, `${id} truth must pass STRICT_OPTS`);
      assert.equal(built.baselineCheck.errors.length, 0, `${id} baseline has validation errors`);
      assert.equal(built.truthCheck.errors.length, 0, `${id} truth has validation errors`);
    }
  });

  it('constructs distinct, non-trivial contrasts for all six scenarios', () => {
    const wp = buildFixtureModels('wrongPart');
    const wpBase = wp.baseline.parts.find((p) => p.id === 'slotB');
    const wpTruth = wp.truth.parts.find((p) => p.id === 'slotB');
    assert.notEqual(wpBase.part, wpTruth.part);
    assert.equal(wpBase.color, wpTruth.color);

    const wc = buildFixtureModels('wrongColor');
    const wcBase = wc.baseline.parts.find((p) => p.id === 'slotB');
    const wcTruth = wc.truth.parts.find((p) => p.id === 'slotB');
    assert.equal(wcBase.part, wcTruth.part);
    assert.notEqual(wcBase.color, wcTruth.color);

    const dup = buildFixtureModels('duplicateInstances');
    const dupBase3004 = dup.baseline.parts.filter((p) => p.part === '3004');
    const dupTruth3004 = dup.truth.parts.filter((p) => p.part === '3004');
    assert.equal(dupBase3004.length, 2);
    assert.equal(dupTruth3004.length, 2);
    assert.notEqual(
      dupBase3004.find((p) => p.id === 'dupB').color,
      dupTruth3004.find((p) => p.id === 'dupB').color,
    );

    const mp = buildFixtureModels('missingPart');
    assert.equal(mp.truth.parts.length - mp.baseline.parts.length, 1);

    const ep = buildFixtureModels('extraPart');
    assert.equal(ep.baseline.parts.length - ep.truth.parts.length, 1);

    const nc = buildFixtureModels('noChange');
    assert.equal(nc.baseline.parts.length, nc.truth.parts.length);
    for (const part of nc.baseline.parts) {
      const twin = nc.truth.parts.find((p) => p.id === part.id);
      assert.ok(twin);
      assert.equal(part.part, twin.part);
      assert.equal(part.color, twin.color);
    }
  });

  it('builds verified synthetic multi-view fixtures with SHA dual bindings and neutral filenames', async () => {
    const report = await runBenchmark({ suite: 'full', maxTrials: 24 });
    assert.equal(report.synthetic, true);
    assert.equal(report.experiment.noTruthHint, true);
    assert.equal(report.experiment.noCandidateHint, true);
    assert.equal(report.experiment.noTargetHint, true);
    assert.equal(report.experiment.noFilenameAnswers, true);
    assert.equal(report.summary.totalCases, 6);
    assert.equal(report.summary.allFixturesStrictValid, true);
    assert.equal(report.summary.allShaBindingsOk, true);
    assert.equal(report.summary.allFilenamesNeutral, true);
    assert.ok(Array.isArray(report.scenarios) && report.scenarios.length === 6);
    assert.ok(Array.isArray(report.failures));
    assert.ok(Array.isArray(report.abstentions));
    assert.ok(report.disclaimer.includes('SYNTHETIC'));

    const byId = new Map(report.scenarios.map((s) => [s.id, s]));
    assert.equal(byId.get('wrongPart').expectedDelta.missingParts, 1);
    assert.equal(byId.get('wrongPart').expectedDelta.extraParts, 1);
    assert.equal(byId.get('wrongColor').expectedDelta.missingParts, 0);
    assert.equal(byId.get('wrongColor').expectedDelta.extraParts, 0);
    assert.equal(byId.get('wrongColor').expectedDelta.exactPartColorDiffCount, 2);
    assert.equal(byId.get('duplicateInstances').expectedDelta.exactPartColorDiffCount, 2);
    assert.equal(byId.get('missingPart').expectedDelta.missingParts, 1);
    assert.equal(byId.get('missingPart').expectedDelta.extraParts, 0);
    assert.equal(byId.get('extraPart').expectedDelta.missingParts, 0);
    assert.equal(byId.get('extraPart').expectedDelta.extraParts, 1);
    assert.equal(byId.get('noChange').expectedDelta.exactPartColorDiffCount, 0);

    for (const s of report.scenarios) {
      assert.equal(s.photos.count, 8);
      assert.equal(s.photos.bindingOk, true);
      assert.equal(s.photos.filenamesNeutral, true);
      assert.equal(s.inputs.noTruthPassed, true);
      assert.equal(s.inputs.noCandidateHintPassed, true);
      assert.equal(s.inputs.noTargetHintPassed, true);
      assert.equal(s.inputs.noFilenameAnswer, true);
    }

    if (!report.available) {
      assert.equal(report.status, 'pending-integration');
      assert.equal(report.summary.pendingCases, 6);
      assert.equal(report.pendingRetests.length, 6);
      for (const s of report.scenarios) {
        assert.equal(s.status, 'pending-integration');
        assert.equal(s.cli, null, 'must not fabricate C CLI output');
        assert.equal(s.scores, null, 'must not fabricate D scores');
      }
    } else {
      assert.equal(report.summary.pendingCases, 0);
      assert.equal(report.pendingRetests.length, 0);
      for (const s of report.scenarios) {
        assert.ok(s.status === 'ran' || s.status === 'failed');
        assert.equal(s.cli.unchangedOnDisk, true);
        if (s.safety) {
          assert.equal(s.safety.identityAccepted, false);
          assert.equal(s.safety.applied, 0);
        }
        if (s.scores) {
          assert.equal(typeof s.scores.baseline.partF1, 'number');
          assert.equal(typeof s.scores.proposed.partF1, 'number');
        }
      }
    }
  });

  it('supports CLI execution and rejects invalid arguments with exit 2', () => {
    const ok = spawnSync(process.execPath, [BENCH_CLI, '--suite', 'quick', '--max-trials', '12'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 180000,
      windowsHide: true,
    });
    assert.equal(ok.status, 0, ok.stderr);
    const json = JSON.parse((ok.stdout || '').trim());
    assert.equal(json.suite, 'quick');
    assert.equal(json.synthetic, true);
    assert.equal(json.summary.totalCases, 3);
    assert.equal(json.summary.allFixturesStrictValid, true);
    assert.equal(json.summary.allShaBindingsOk, true);

    const bad = spawnSync(process.execPath, [BENCH_CLI, '--suite', 'bogus'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
    assert.equal(bad.status, 2);
  });
});
