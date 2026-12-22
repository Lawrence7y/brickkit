/**
 * Phase 42E — invariants and positives for the independent whole-model
 * auto-review benchmark.  The module runs one lightweight suite once; it
 * never skips and never re-runs the full benchmark.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { runExperiment } from '../tools/bench-auto-review.mjs';

const report = await runExperiment({ suite: 'quick' });
const byId = new Map(report.scenarios.map((scenario) => [scenario.id, scenario]));
const modes = ['default', 'adaptiveFine'];
const runsOf = (scenario) => modes.map((mode) => ({ mode, run: scenario.runs[mode] }));
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

test('benchmark is available, synthetic-by-construction, and leaves no temp paths in stdout JSON', () => {
  assert.equal(report.generator, 'phase42-independent-auto-review-bench/1');
  assert.equal(report.suite, 'quick');
  assert.equal(report.synthetic, true);
  assert.equal(report.available, true, report.unavailableReason || 'benchmark unavailable');
  assert.equal(report.unavailableReason, null);
  assert.deepEqual(report.benchmark.scenarios, ['brickPlateB', 'correctBaseline', 'lockedNegative']);
  assert.equal(report.benchmark.totalRuns, 6);
  assert.equal(report.experiment.noPartIdHint, true);
  assert.equal(report.experiment.noAlternativesHint, true);
  assert.deepEqual(report.experiment.modes.map((m) => m.id), modes);

  const text = JSON.stringify(report);
  assert.ok(!text.includes(os.tmpdir()), 'report must not leak the temporary fixture root');
  assert.ok(!text.includes('brickkit-phase42-auto-review-bench-'), 'report must not leak temp directory names');
  assert.match(report.disclaimer, /不是实拍/);
});

test('fixtures use legal whole models and truth-derived synthetic multi-view masks', () => {
  for (const scenario of report.scenarios) {
    assert.equal(scenario.models.truthValid, true, `${scenario.id}: truth must be legal`);
    assert.equal(scenario.models.baselineValid, true, `${scenario.id}: baseline/wrong model must be legal`);
    assert.equal(scenario.models.partCount, 5);
    assert.deepEqual(scenario.models.candidateSlots.map((slot) => slot.id), ['postA', 'postB']);
    assert.deepEqual(scenario.models.staticReferences, ['railW', 'railS']);
    assert.ok(scenario.models.candidateSlots.every((slot) => !/target/i.test(slot.id)),
      'answer-hinting instance names must not appear as rules');
    assert.equal(scenario.photos.count, 8);
    assert.deepEqual(scenario.photos.size, [224, 224]);
    assert.equal(scenario.photos.source, 'truth-model-orthographic-projection');
    assert.deepEqual(scenario.photos.maskBinding, ['sha256', 'photoSha256']);
    assert.match(scenario.photos.method, /synthetic/);
    assert.match(scenario.photos.method, /truth model/);
    assert.ok(!/real photo|实拍/.test(scenario.photos.method.replace(/not real photography/, '')));
    // Expected instances are computed from truth/baseline connector+coordinate differences.
    for (const row of scenario.expected.rows) {
      assert.ok(scenario.models.candidateSlots.some((slot) => slot.id === row.id));
      assert.ok(row.truthPart !== null);
      assert.ok(Array.isArray(row.truthAt));
    }
  }
});

test('every CLI run is a real auto-targets read-only invocation with unchanged inputs', () => {
  for (const scenario of report.scenarios) {
    for (const { mode, run } of runsOf(scenario)) {
      assert.equal(run.cli.command, 'review-part-hypotheses');
      assert.equal(run.cli.autoTargets, true);
      assert.equal(run.cli.partIdHint, false);
      assert.equal(run.cli.alternativesHint, false);
      assert.equal(run.cli.status, 0, `${scenario.id}/${mode}: ${JSON.stringify(run.cli)}`);
      assert.equal(run.cli.ok, true);
      assert.equal(run.cli.format, 'brickkit-review-part-hypotheses/1');
      assert.deepEqual(run.cli.errors, []);
      assert.equal(run.cli.unavailable, false);
      assert.ok(run.cli.flags.includes('--auto-targets'));
      if (mode === 'default') {
        assert.deepEqual(run.cli.flags.filter((f) => f === '--adaptive' || f === '--fine-geometry'), []);
      } else {
        assert.ok(run.cli.flags.includes('--adaptive'));
        assert.ok(run.cli.flags.includes('--fine-geometry'));
      }
      assert.equal(run.inputs.unchangedOnDisk, true, `${scenario.id}/${mode}: fixture files changed`);
      assert.equal(run.safety.applied, 0);
      assert.equal(run.safety.identityAccepted, false);
      assert.ok(isRecord(run.inputs.reportSummary));
      assert.equal(run.inputs.reportSummary.autoTargets, true);

      const expectedIds = scenario.expected.mismatchIds;
      assert.ok(run.selection.selected.length <= 1, 'auto-targets must never form a joint request');
      for (const id of run.selection.selected) {
        assert.ok([...scenario.models.candidateSlots.map((slot) => slot.id), ...scenario.models.staticReferences].includes(id));
      }
      for (const suspect of run.selection.suspects) {
        assert.ok(typeof suspect.id === 'string' && suspect.id.length > 0);
        assert.ok(suspect.views >= 2, 'suspects must have independent-view support');
      }
      if (expectedIds.length === 0) {
        assert.deepEqual(run.selection.selected, [], 'correct baseline must not produce a false positive target');
      } else {
        assert.ok(run.selection.selected.length === 0 || expectedIds.includes(run.selection.selected[0]),
          `${scenario.id}/${mode}: selected instance must be a truth mismatch or abstain`);
      }
      assert.deepEqual(run.selection.falsePositiveIds, []);

      const c = run.candidates;
      assert.equal(c.hypothesisCount, c.rankedCount, 'ranking must cover every physical candidate');
      assert.equal(c.baselineMismatchCount, expectedIds.length);
      assert.ok(c.evaluated === null || (c.evaluated >= 0 && c.evaluated <= 24));
      assert.ok(typeof c.truncated === 'boolean' || c.truncated === null);
      if (c.truncated === true) {
        assert.equal(run.decision.bestId, null, 'truncated space must not give a unique suggestion');
        assert.equal(run.decision.uniqueSuggestion, false);
      }
      const ids = new Set();
      c.rows.forEach((row, index) => {
        assert.equal(row.rank, index + 1);
        assert.ok(!ids.has(row.id), 'ranking ids must be unique');
        ids.add(row.id);
        assert.ok(row.support === null || row.support >= 0);
        assert.ok(row.regress === null || row.regress >= 0);
        assert.ok(typeof row.evaluationAvailable === 'boolean');
        if (!row.evaluationAvailable) {
          assert.ok(row.unavailableReason, 'unavailable candidate must give a reason');
          assert.equal(row.physicalGain, null, 'unavailable candidate must not claim positive gain');
          assert.equal(row.matchedTruthPose, false);
        }
        if (row.matchedTruthPose) {
          assert.equal(row.evaluationAvailable, true);
          assert.equal(row.replayConsistent, true, 'truth pose match must survive full after replay');
          assert.ok(row.physicalGain >= 1, 'truth candidate must improve physical consistency');
          assert.deepEqual(row.poseDiffs, []);
          assert.equal(row.connectionDiff?.errorKeys.length, 0);
          assert.ok(row.contactPairCount > 0);
          assert.equal(row.verdict, 'improved');
        }
      });
      assert.equal(c.truthRows.length, c.rows.filter((row) => row.matchedTruthPose).length);

      if (mode === 'adaptiveFine') {
        assert.equal(run.fineGeometry.enabled, true);
        assert.equal(run.fineGeometry.present, true);
        assert.ok(run.fineGeometry.rows.length <= run.fineGeometry.maxCandidates,
          'fine rows must respect the reported candidate budget');
        for (const row of run.fineGeometry.rows) {
          assert.equal(typeof row.delta, 'number');
          assert.ok(Number.isFinite(row.delta));
          assert.ok(row.support >= 0 && row.regress >= 0);
        }
        assert.equal(run.fineGeometry.budgetValid, true, 'fine budget must be 8..16');
        assert.ok(run.fineGeometry.maxCandidates >= 8 && run.fineGeometry.maxCandidates <= 16,
          'hard upper bound for fine candidates is 16');
        assert.equal(run.fineGeometry.rowsWithinBudget, true);
        assert.equal(run.fineGeometry.uncoveredMarked, true,
          'uncovered fine candidates must carry a real truncation marker');
        if (c.rankedCount === 0) {
          assert.equal(run.fineGeometry.skipped, true);
          assert.deepEqual(run.fineGeometry.rows, []);
        }
      }
    }
    assert.equal(scenario.comparison.inputSummaryUnchanged, true, `${scenario.id}: input summary changed between modes`);
    assert.equal(scenario.comparison.onDiskUnchanged, true, `${scenario.id}: fixture bytes changed`);
    assert.equal(scenario.comparison.selectionStable, true, `${scenario.id}: auto selection unstable`);
    assert.equal(scenario.comparison.decisionStable, true, `${scenario.id}: decision unstable`);
  }
});

test('positive: brick/plate mismatch is localized and truth part+pose ranks first without being confirmed', () => {
  const scenario = byId.get('brickPlateB');
  assert.ok(scenario);
  assert.equal(scenario.expected.mismatchIds.length, 1);
  const [expectedId] = scenario.expected.mismatchIds;
  for (const { mode, run } of runsOf(scenario)) {
    assert.deepEqual(run.selection.selected, [expectedId], `${mode}: expected the mismatched instance`);
    assert.equal(run.selection.localized, true);
    assert.deepEqual(run.selection.notLocatedIds, []);
    assert.equal(run.candidates.truthInRanking, true, `${mode}: truth part+pose must enter the ranking`);
    assert.ok(run.candidates.truthRank !== null && run.candidates.truthRank <= 3);
    const truth = run.candidates.truthRows[0];
    assert.ok(truth.physicalGain >= 1);
    assert.ok(truth.support >= 2, `${mode}: need independent support`);
    assert.equal(truth.regress, 0);
    assert.equal(truth.verdict, 'improved');
    assert.equal(run.decision.ranking, 'ambiguous', `${mode}: truncated/indistinguishable space must abstain`);
    assert.equal(run.decision.uniqueSuggestion, false, 'ranked truth is not a unique suggestion');
    assert.equal(run.decision.falsePositiveSuggestion, false);
    assert.equal(run.safety.applied, 0, 'no actual writeback');
    assert.ok(run.retakes.suggestions.length <= 3);
  }
  const plain = scenario.runs.default;
  const enhanced = scenario.runs.adaptiveFine;
  assert.ok(enhanced.candidates.evaluated >= plain.candidates.evaluated,
    'adaptive mode must not silently evaluate fewer candidates');
  assert.equal(enhanced.adaptive.reported, true, 'adaptive stats must be reported');
  assert.ok(enhanced.fineGeometry.rows.length > 0, 'fine-geometry rows must be present for a solved scenario');
  assert.equal(typeof enhanced.fineGeometry.available, 'boolean', 'fine availability must be explicit');
});

test('replay evaluator rejects correct part number with wrong pose or connector', () => {
  const checked = [];
  for (const scenario of report.scenarios) {
    for (const row of scenario.poseNegativeControl) {
      const evalRow = row.evaluation;
      assert.ok(['correct-part-wrong-at-no-snap', 'correct-part-wrong-snap'].includes(row.label));
      assert.equal(evalRow.matchesTruth, false, `${row.id}: wrong pose/connector cannot match truth`);
      if (!evalRow.available) {
        assert.ok(evalRow.unavailableReason);
        assert.equal(evalRow.physicalGain, null);
      } else {
        assert.equal(evalRow.replayConsistent, true);
        assert.equal(evalRow.physicalGain, 0, `${row.id}: no positive physical gain`);
        assert.equal(evalRow.connectionGain, 0);
        assert.ok(evalRow.poseDiffs && evalRow.poseDiffs.length > 0, `${row.id}: pose diff must be reported`);
        assert.ok(evalRow.connectionDiff && evalRow.connectionDiff.errorKeys.length > 0,
          `${row.id}: real connector diff must be reported`);
      }
      checked.push(row.id);
    }
  }
  assert.ok(checked.includes('POSE-AT-postB') && checked.includes('POSE-SNAP-postB'));
  const falseGain = report.findings.find((f) => f.code === 'pose-negative-false-gain');
  assert.equal(falseGain?.count, 0);
});

test('fine candidate budget is checked from the CLI report, with hard upper bound 16', () => {
  const observed = report.findings.find((f) => f.code === 'fine-max-candidates-observed');
  assert.equal(observed?.hardUpperBound, 16);
  for (const cap of observed.values) assert.ok(cap >= 8 && cap <= 16, `observed cap ${cap} outside 8..16`);
  assert.equal(report.findings.find((f) => f.code === 'fine-budget-invalid')?.count, 0);
  assert.equal(report.findings.find((f) => f.code === 'fine-uncovered-unmarked')?.count, 0);
  const enhanced = byId.get('brickPlateB').runs.adaptiveFine;
  assert.equal(enhanced.fineGeometry.rowsWithinBudget, true);
  assert.ok(enhanced.fineGeometry.rows.length <= enhanced.fineGeometry.maxCandidates);
  if (enhanced.fineGeometry.uncoveredCandidates) {
    assert.equal(enhanced.fineGeometry.truncated, true);
  }
});

test('negatives: correct baseline abstains and a real protection lock blocks repositioning', () => {
  const correct = byId.get('correctBaseline');
  for (const { mode, run } of runsOf(correct)) {
    assert.deepEqual(correct.expected.mismatchIds, []);
    assert.deepEqual(run.selection.selected, []);
    assert.deepEqual(run.selection.suspects, []);
    assert.equal(run.selection.localized, true);
    assert.deepEqual(run.selection.falsePositiveIds, []);
    assert.equal(run.candidates.hypothesisCount, 0);
    assert.equal(run.candidates.evaluated, 0);
    assert.equal(run.decision.ranking, 'insufficient');
    assert.equal(run.decision.bestId, null);
    assert.equal(run.retakes.summary.planned, false);
    assert.ok(run.abstention.reasons.ranking.includes('no-suspects'));
  }

  const locked = byId.get('lockedNegative');
  assert.equal(locked.expected.mismatchIds.length, 1);
  for (const { mode, run } of runsOf(locked)) {
    assert.deepEqual(run.selection.selected, [], `${mode}: locked instance cannot be selected`);
    assert.equal(run.selection.localized, false);
    assert.deepEqual(run.selection.notLocatedIds, locked.expected.mismatchIds);
    assert.ok(run.abstention.reasons.blockedCodes.includes('target-locked'), `${mode}: real lock must be recorded`);
    assert.ok(run.abstention.reasons.selection.includes('all-suspects-locked'));
    assert.equal(run.candidates.hypothesisCount, 0);
    assert.equal(run.candidates.evaluated, 0, `${mode}: locked instance must not be trial-swapped`);
    assert.equal(run.decision.ranking, 'insufficient');
    assert.equal(run.decision.uniqueSuggestion, false);
    assert.equal(run.safety.applied, 0);
  }
});
