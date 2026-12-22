/**
 * Phase 43E — fast, self-contained invariants for the independent retake-gain
 * benchmark.  The module starts the lightweight suite once through the real CLI
 * and shares that report across every test; no test is skipped and the full
 * benchmark is not re-run here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runExperiment } from '../tools/bench-retake-review.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(ROOT, 'tools/bench-retake-review.mjs');
const cliResult = spawnSync(process.execPath, [cli, 'quick'], {
  cwd: ROOT, encoding: 'utf8', timeout: 300000, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
});
if (cliResult.status !== 0) {
  throw new Error(`benchmark CLI failed: status=${cliResult.status} stderr=${cliResult.stderr}`);
}
const report = JSON.parse(cliResult.stdout);
const byId = new Map(report.scenarios.map((s) => [s.id, s]));
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finding = (code) => report.findings.find((f) => f.code === code);
const runPhases = (scenario) => ['before', 'after']
  .map((phase) => ({ phase, run: scenario[phase] })).filter((entry) => isRecord(entry.run));
const allRuns = (scenario) => [...runPhases(scenario),
  ...(scenario.controls || []).map((c) => ({ phase: c.id, run: c.run }))].filter((entry) => isRecord(entry.run));

/** Per-candidate strict physical replay: complete poses and interfaces, not just H ids. */
function assertCandidateReplayRows(run, where) {
  assert.ok(isRecord(run) && isRecord(run.candidates) && Array.isArray(run.candidates.rows),
    `${where}: candidate rows missing`);
  assert.ok(run.candidates.rows.length > 0, `${where}: no candidates to replay`);
  for (const row of run.candidates.rows) {
    assert.ok(typeof row.id === 'string' && row.id, `${where}: candidate id`);
    assert.equal(row.identity.replayScope, 'all-model-instances-poses-and-connectors', `${where}/${row.id}`);
    assert.ok(Array.isArray(row.changes) && row.changes.length > 0, `${where}/${row.id}: changes missing`);
    for (const change of row.changes) {
      assert.ok(typeof change.partId === 'string' && change.partId, `${where}/${row.id}: change partId`);
      assert.ok(isRecord(change.after) && typeof change.after.part === 'string', `${where}/${row.id}: change part`);
      assert.ok(Array.isArray(change.after.at) && change.after.at.length === 3
        && change.after.at.every(Number.isFinite), `${where}/${row.id}: full at vector`);
      assert.ok(Number.isFinite(change.after.rot ?? 0), `${where}/${row.id}: full rot`);
      assert.equal(typeof (change.after.up ?? '+y'), 'string', `${where}/${row.id}: full up`);
    }
    assert.ok(row.identity.poseDiffCount === null || Number.isInteger(row.identity.poseDiffCount));
    assert.ok(row.identity.interfaceErrorCount === null || Number.isInteger(row.identity.interfaceErrorCount));
    if (row.evaluation.available === true) {
      assert.equal(row.evaluation.replayed, true, `${where}/${row.id}: replayed`);
      assert.equal(row.evaluation.validateOk, true, `${where}/${row.id}: strict validate`);
      assert.equal(row.evaluation.replayConsistent, true, `${where}/${row.id}: replay consistent`);
      if (row.evaluation.matchesTruth === true) {
        assert.equal(row.identity.poseDiffCount, 0, `${where}/${row.id}: truth pose diff count`);
        assert.equal(row.identity.interfaceErrorCount, 0, `${where}/${row.id}: truth interface errors`);
        assert.deepEqual(row.evaluation.poseDiffs, [], `${where}/${row.id}: no truth pose diffs`);
        assert.equal(row.evaluation.connectionDiff.missingCount, 0, `${where}/${row.id}: missing contacts`);
        assert.equal(row.evaluation.connectionDiff.extraCount, 0, `${where}/${row.id}: extra contacts`);
        assert.deepEqual(row.evaluation.connectionDiff.errorKeys, [], `${where}/${row.id}: contact error keys`);
      }
    }
  }
}

/** Stricter positive-scenario replay: whole truth pose, unique after, no truncation, no writeback. */
function assertPositiveUniqueScenario(scenario) {
  const where = scenario.id;
  assert.equal(scenario.retake.performed, true, `${where}: retake performed`);
  assert.equal(scenario.retake.usedCliSuggestion, true, `${where}: CLI suggestion used`);
  assert.equal(scenario.retake.originalPhotosUnchanged, true, `${where}: original photos unchanged`);
  assert.ok(scenario.retake.rounds >= 1 && Array.isArray(scenario.retakeRounds)
    && scenario.retakeRounds.length === scenario.retake.rounds, `${where}: round log`);
  const before = scenario.before;
  const after = scenario.after;
  assert.ok(isRecord(before) && isRecord(after), `${where}: before/after runs`);
  assertCandidateReplayRows(before, `${where}/before`);
  assertCandidateReplayRows(after, `${where}/after`);
  assert.equal(scenario.comparison.firstReliableUniqueSuggestion, true, where);
  assert.equal(scenario.comparison.lostUniqueSuggestion, false, where);
  assert.equal(scenario.comparison.rankingAlsoUniqueAfter, true, where);
  assert.equal(scenario.comparison.fineOnlyResolvedTieAfter, false, where);
  assert.equal(scenario.comparison.fineOnlyGain, false, where);

  assert.equal(before.disambiguation.decision, 'insufficient', `${where}/before: honest abstention`);
  assert.equal(before.disambiguation.bestId, null, `${where}/before: no unique suggestion`);
  assert.equal(before.ranking.bestId, null, `${where}/before: no unique ranking suggestion`);
  assert.equal(before.replay.rankingTruthRank, 1, `${where}/before: truth replayed at rank 1`);
  assert.equal(before.replay.disambiguationTruthRank, 1, `${where}/before: truth replayed at rank 1`);
  assert.equal(before.safety.applied, 0, where);
  assert.equal(before.safety.identityAccepted, false, where);
  assert.equal(before.inputs.unchangedOnDisk, true, where);

  assert.equal(after.disambiguation.decision, 'review-candidate', `${where}/after`);
  assert.equal(after.ranking.decision, 'review-candidate', `${where}/after`);
  assert.ok(typeof after.disambiguation.bestId === 'string', `${where}/after: unique bestId`);
  assert.ok(typeof after.ranking.bestId === 'string', `${where}/after: unique ranking bestId`);
  const bestRow = after.candidates.rows.find((row) => row.id === after.disambiguation.bestId);
  assert.ok(bestRow, `${where}/after: bestId points at a replayed candidate`);
  assert.equal(bestRow.evaluation.matchesTruth, true, `${where}/after: best candidate matches full truth`);
  assert.equal(bestRow.identity.poseDiffCount, 0, `${where}/after: best pose diffs`);
  assert.equal(bestRow.identity.interfaceErrorCount, 0, `${where}/after: best interface errors`);
  assert.equal(after.replay.disambiguationBestMatchesTruth, true, where);
  assert.equal(after.replay.rankingBestMatchesTruth, true, where);
  assert.equal(after.replay.disambiguationTopMatchesTruth, true, where);
  assert.equal(after.replay.rankingTopMatchesTruth, true, where);
  assert.equal(after.disambiguation.usedFine, true, where);
  assert.equal(after.candidates.truncated, false, `${where}/after: no candidate truncation`);
  assert.equal(after.disambiguation.truncated, false, `${where}/after: no disambiguation truncation`);
  assert.equal(after.ranking.truncated, false, `${where}/after: no ranking truncation`);
  assert.equal(after.safety.applied, 0, where);
  assert.equal(after.safety.identityAccepted, false, where);
  assert.equal(after.inputs.unchangedOnDisk, true, where);

  const uniqueRounds = [];
  for (const round of scenario.retakeRounds) {
    assert.ok(Number.isFinite(round.direction?.azimuth) && Number.isFinite(round.direction?.elevation), where);
    assert.equal(round.comparableNewDirection, true, `${where}/round${round.round}: comparable direction`);
    assert.equal(round.suggestionMatchesAdded, true, `${where}/round${round.round}: direction matches added photo`);
    assert.equal(round.safety.applied, 0, `${where}/round${round.round}`);
    assert.equal(round.safety.identityAccepted, false, `${where}/round${round.round}`);
    assert.equal(round.inputsUnchangedOnDisk, true, `${where}/round${round.round}`);
    assertCandidateReplayRows(round.run, `${where}/round${round.round}`);
    assert.equal(round.replay.truthRank, 1, `${where}/round${round.round}: truth replayed`);
    assert.equal(round.replay.rankingTopMatchesTruth, true, `${where}/round${round.round}`);
    assert.equal(round.replay.disambiguationTopMatchesTruth, true, `${where}/round${round.round}`);
    if (round.firstReliableUniqueSuggestion === true) uniqueRounds.push(round.round);
  }
  assert.deepEqual(uniqueRounds, [scenario.retakeRounds.at(-1).round],
    `${where}: unique suggestion appears only at the final recorded round`);
}

test('benchmark is available, synthetic-by-construction, compact and leaks no temp paths', async () => {
  assert.equal(report.generator, 'phase43-independent-retake-bench/1');
  assert.equal(report.suite, 'quick');
  assert.equal(report.synthetic, true);
  assert.equal(report.available, true, report.unavailableReason || 'benchmark unavailable');
  assert.deepEqual(report.benchmark.quickScenarios,
    ['brickPlateAuto', 'correctBaselineAuto', 'dupShaControlManual', 'lockedManual', 'snotVsBrickManual']);
  assert.deepEqual(report.scenarios.map((s) => s.id), [...report.scenarios.map((s) => s.id)].sort());
  assert.match(report.disclaimer, /不是实拍/);
  assert.match(report.disclaimer, /共享同一几何投影/);
  const text = JSON.stringify(report);
  assert.ok(!text.includes(os.tmpdir()), 'report must not leak the temp root');
  assert.ok(!text.includes('brickkit-phase43-retake-bench-'), 'report must not leak temp directory names');
  assert.ok(!text.includes(ROOT), 'report must not leak the repository root');
  await assert.rejects(runExperiment({ suite: 'invalid-suite' }), /unknown suite/);
});

test('real CLI is called with --disambiguate and every run leaves inputs and locks untouched', () => {
  for (const scenario of report.scenarios) {
    for (const { phase, run } of allRuns(scenario)) {
      const where = `${scenario.id}/${phase}`;
      assert.equal(run.cli.command, 'review-part-hypotheses', where);
      assert.ok(run.cli.flags.includes('--disambiguate'), `${where}: must call the real --disambiguate CLI`);
      assert.equal(run.cli.status, 0, `${where}: ${JSON.stringify(run.cli)}`);
      assert.equal(run.cli.ok, true, where);
      assert.equal(run.cli.format, 'brickkit-review-part-hypotheses/1', where);
      assert.equal(run.cli.unavailable, false, where);
      assert.equal(run.inputs.unchangedOnDisk, true, `${where}: fixture bytes changed during a CLI run`);
      assert.equal(run.safety.applied, 0, where);
      assert.equal(run.safety.identityAccepted, false, where);
      if (scenario.mode.autoTargets) {
        assert.equal(run.cli.autoTargets, true, where);
        assert.equal(run.cli.adaptive, true, where);
        assert.equal(run.cli.partIdHint, null, where);
        assert.deepEqual(run.cli.alternativesHint, null, where);
        assert.ok(run.cli.flags.includes('--auto-targets'), where);
        assert.ok(run.cli.flags.includes('--adaptive'), where);
        assert.ok(!run.cli.flags.includes('--part-id'), where);
        assert.ok(!run.cli.flags.includes('--alternatives'), where);
      } else {
        assert.equal(typeof run.cli.partIdHint, 'string', where);
        assert.ok(run.cli.alternativesHint.length >= 2, `${where}: candidate domain must be disclosed`);
        assert.equal(scenario.mode.limitedCandidateDomain, true, where);
      }
    }
    assert.equal(scenario.comparison.autoApplied, false, scenario.id);
    assert.equal(scenario.comparison.allRoundsSafetyClean, true, scenario.id);
    assert.equal(scenario.comparison.allRoundsComparable, true, scenario.id);
    for (const round of scenario.retakeRounds) {
      assert.equal(round.safety.applied, 0, `${scenario.id}: round ${round.round} applied a swap`);
      assert.equal(round.safety.identityAccepted, false, `${scenario.id}: round ${round.round} accepted identity`);
      assert.equal(round.inputsUnchangedOnDisk, true, `${scenario.id}: round ${round.round} rewrote fixture bytes`);
      assert.equal(round.comparableNewDirection, true, `${scenario.id}: round ${round.round} reused a known direction`);
      assert.equal(round.suggestionMatchesAdded, true, `${scenario.id}: round ${round.round} did not use the CLI direction`);
    }
  }
  assert.equal(finding('input-bytes-changed')?.count, 0);
  assert.equal(finding('auto-applied-writeback')?.count, 0);
});

test('whole-candidate replay uses instances, part numbers, poses and interfaces, not H-id position', () => {
  for (const scenario of report.scenarios) {
    for (const { phase, run } of runPhases(scenario)) {
      const where = `${scenario.id}/${phase}`;
      const replay = run.replay;
      assert.equal(replay.scope, 'truth-replay-of-complete-candidate-instances-poses-and-connectors', where);
      assert.ok(replay.truthRank === null || Number.isInteger(replay.truthRank), where);
      assert.ok(replay.rankingTopId === null || typeof replay.rankingTopId === 'string', where);
      assert.ok(replay.disambiguationTopId === null || typeof replay.disambiguationTopId === 'string', where);
      assert.ok(replay.rankingTopRank === null || Number.isInteger(replay.rankingTopRank), where);
      assert.ok(replay.rankingTruthRank === null || Number.isInteger(replay.rankingTruthRank), where);
      assert.ok(replay.disambiguationTruthRank === null || Number.isInteger(replay.disambiguationTruthRank), where);
      assert.ok(replay.rankingBestId === null || typeof replay.rankingBestId === 'string', where);
      assert.ok(replay.disambiguationBestId === null || typeof replay.disambiguationBestId === 'string', where);
      assert.equal(replay.disambiguationBestRank === null || Number.isInteger(replay.disambiguationBestRank), true, where);
      assert.equal(replay.rankingTopId, run.candidates.rows[0]?.id ?? null, `${where}: ranking top must be ranking.ranked[0]`);
      assert.equal(replay.rankingTopRank, run.candidates.rows[0]?.rank ?? null, where);
      const disFirst = run.disambiguation?.ranked?.find((r) => r.rank === 1) ?? null;
      assert.equal(replay.disambiguationTopId, disFirst?.id ?? null, `${where}: disambiguation top must be dis.ranked rank===1`);
      assert.equal(replay.disambiguationTopRank, disFirst?.rank ?? null, `${where}: do not use base ranking rank for disambiguation`);
      assert.equal(replay.rankingBestId, run.ranking.bestId ?? null, where);
      assert.equal(replay.disambiguationBestId, run.disambiguation?.bestId ?? null, where);
      if (replay.rankingTruthRank !== null) {
        assert.equal(run.candidates.rows[replay.rankingTruthRank - 1].evaluation.matchesTruth, true,
          `${where}: ranking truth rank must point at a replayed whole-candidate match`);
      }
      if (replay.disambiguationTruthRank !== null) {
        const disTruthRow = run.disambiguation.ranked.find((r) => r.rank === replay.disambiguationTruthRank);
        assert.equal(disTruthRow?.id, replay.disambiguationTruthIds[0], where);
        assert.equal(run.candidates.rows.find((r) => r.id === disTruthRow?.id)?.evaluation.matchesTruth, true,
          `${where}: disambiguation truth rank must use actual replay, not baseRank`);
      }
      for (const row of run.candidates.rows) {
        assert.equal(row.identity.replayScope, 'all-model-instances-poses-and-connectors', `${where}/${row.id}`);
        assert.ok(Array.isArray(row.changes), `${where}/${row.id}: complete change set missing`);
        assert.ok(row.identity.contactPairCount === null || Number.isInteger(row.identity.contactPairCount));
        assert.ok(row.identity.poseDiffCount === null || Number.isInteger(row.identity.poseDiffCount));
        assert.ok(row.identity.interfaceErrorCount === null || Number.isInteger(row.identity.interfaceErrorCount));
        if (row.evaluation.available) {
          assert.equal(row.evaluation.replayed, true, `${where}/${row.id}`);
          assert.equal(row.evaluation.replayConsistent, true, `${where}/${row.id}`);
        }
      }
      if (replay.truthRank !== null) {
        assert.equal(replay.truthRank, replay.rankingTruthRank, where);
        assert.ok(run.candidates.rows[replay.truthRank - 1].evaluation.matchesTruth,
          `${where}: numeric truth rank must point at a replayed whole-candidate match`);
      }
    }
    const cmp = scenario.comparison;
    assert.ok(cmp.beforeTruthRank === null || Number.isInteger(cmp.beforeTruthRank), scenario.id);
    assert.ok(cmp.afterTruthRank === null || Number.isInteger(cmp.afterTruthRank), scenario.id);
    assert.ok(cmp.beforeTopId === null || typeof cmp.beforeTopId === 'string', scenario.id);
    assert.ok(cmp.afterTopId === null || typeof cmp.afterTopId === 'string', scenario.id);
    if (!cmp.retakePerformed) {
      assert.equal(cmp.firstReliableUniqueSuggestion, null, `${scenario.id}: no gain without a retake`);
      assert.equal(cmp.lostUniqueSuggestion, null, `${scenario.id}: no loss without a retake`);
      assert.equal(cmp.fineOnlyGain, null, `${scenario.id}: no gain without a retake`);
      assert.equal(cmp.afterTruthRank, null, scenario.id);
      assert.equal(cmp.afterTopId, null, scenario.id);
    }
  }
});

test('fixtures use legal createBuilder models and truth-derived LDraw triangle projections', () => {
  for (const scenario of report.scenarios) {
    assert.equal(scenario.models.truthValid, true, `${scenario.id}: truth must pass STRICT_OPTS`);
    assert.equal(scenario.models.baselineValid, true, `${scenario.id}: baseline must pass STRICT_OPTS`);
    assert.equal(scenario.models.partCount, 5, scenario.id);
    assert.deepEqual(scenario.models.candidateSlots, ['postA', 'postB']);
    assert.deepEqual(scenario.models.staticLandmarks, ['railW', 'railS']);
    assert.equal(scenario.photos.source, 'truth-model-real-ldraw-triangles-fixed-baseline-frame');
    assert.match(scenario.photos.method, /LDraw/);
    assert.match(scenario.photos.method, /not real photography/);
    assert.deepEqual(scenario.photos.maskBinding, ['sha256', 'photoSha256']);
    assert.match(scenario.photos.framing, /createBaselineProjectionFrame/);
    for (const row of scenario.expected.rows) {
      assert.ok(scenario.models.candidateSlots.includes(row.id));
      assert.equal(typeof row.truthPart, 'string');
      assert.ok(Array.isArray(row.truthAt));
    }
  }
});

test('4070 positive: CLI-suggested retakes produce a replayed unique suggestion, not a fine-only gain', () => {
  const scenario = byId.get('snotVsBrickManual');
  assert.ok(scenario);
  assert.deepEqual(scenario.expected.mismatchIds, ['postA']);
  assert.ok(scenario.expected.rows.some((r) => r.id === 'postA' && r.truthPart === '4070'),
    'the existing 4070 positive must stay in the benchmark');
  assert.deepEqual(scenario.photos.initialViews.map((v) => v.id), ['front'],
    'no favourable retake angle may be supplied in the fixture');
  assert.equal(scenario.before.candidates.hypothesisCount >= 2, true);
  assert.equal(scenario.before.disambiguation.decision, 'insufficient');
  assert.equal(scenario.before.replay.rankingTruthRank, 1);
  assert.equal(scenario.before.replay.disambiguationTruthRank, 1);
  assert.equal(scenario.before.replay.rankingTopMatchesTruth, true);
  assert.equal(scenario.before.replay.disambiguationTopMatchesTruth, true);
  assert.equal(scenario.before.replay.rankingBestId, null);
  assert.equal(scenario.before.replay.rankingBestMatchesTruth, false);
  assert.equal(scenario.before.replay.disambiguationBestId, null);
  assert.equal(scenario.before.replay.disambiguationBestMatchesTruth, false);
  assert.equal(scenario.before.fineGeometry.independentViewGroups < 2, true);
  assert.equal(scenario.retake.usedCliSuggestion, true);
  assert.equal(scenario.retake.rounds >= 2, true);
  assert.equal(scenario.retake.originalPhotosUnchanged, true);
  assert.equal(scenario.retake.added.every((r) => Number.isFinite(r.azimuth) && Number.isFinite(r.elevation)), true);
  assert.equal(scenario.after.disambiguation.decision, 'review-candidate');
  assert.equal(scenario.after.replay.disambiguationTopMatchesTruth, true);
  assert.equal(scenario.after.replay.disambiguationBestMatchesTruth, true);
  assert.equal(scenario.after.replay.rankingBestMatchesTruth, true);
  assert.equal(scenario.after.replay.rankingTopMatchesTruth, true);
  assert.equal(scenario.comparison.afterTruthRank, 1);
  assert.equal(scenario.comparison.afterTopId, scenario.after.replay.disambiguationTopId);
  assert.equal(scenario.comparison.firstReliableUniqueSuggestion, true);
  assert.equal(scenario.comparison.lostUniqueSuggestion, false);
  assert.equal(scenario.comparison.rankingAlsoUniqueAfter, true,
    'the base ranking already picked the truth: do not present this as a fine-only win');
  assert.equal(scenario.comparison.fineOnlyResolvedTieAfter, false);
  assert.equal(scenario.comparison.fineOnlyGain, false);
  assert.equal(scenario.after.candidates.truncated, false);
  assert.equal(scenario.after.disambiguation.truncated, false);
  for (const round of scenario.retakeRounds) {
    assert.ok(round.replay.truthRank === null || Number.isInteger(round.replay.truthRank));
    assert.ok(round.replay.topId === null || typeof round.replay.topId === 'string');
    const ids = round.run.disambiguation.ranked.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length, 'ids are round-local and must not be reused as ranks');
    assert.deepEqual(ids.sort(), round.run.candidates.rows.map((r) => r.id).sort());
  }
  const uniqueFinding = finding('first-reliable-unique-suggestion');
  assert.deepEqual(uniqueFinding?.ids || [], ['dupShaControlManual', 'snotVsBrickManual']);
  assert.equal(uniqueFinding?.count, uniqueFinding.ids.length);
  for (const id of uniqueFinding.ids) assertPositiveUniqueScenario(byId.get(id));
  const rankedFirst = finding('ranked-first-not-recommended');
  assert.deepEqual(rankedFirst?.ids || [],
    ['brickPlateAuto/before', 'dupShaControlManual/before', 'snotVsBrickManual/before']);
  assert.equal(finding('fine-only-unique-suggestion')?.count, 0);
});

test('ranked-first truth candidates are real counterexamples to recommending by position', () => {
  const expectedIds = ['brickPlateAuto/before', 'dupShaControlManual/before', 'snotVsBrickManual/before'];
  for (const expectedId of expectedIds) {
    const [id, phase] = expectedId.split('/');
    const scenario = byId.get(id);
    assert.ok(scenario, id);
    const run = scenario[phase];
    assert.ok(isRecord(run), expectedId);
    assertCandidateReplayRows(run, expectedId);
    const replay = run.replay;
    assert.equal(replay.rankingTopRank, 1, expectedId);
    assert.equal(replay.rankingTruthRank, 1, expectedId);
    assert.equal(replay.rankingTopMatchesTruth, true, `${expectedId}: first-ranked candidate must be replayed honestly`);
    assert.equal(replay.disambiguationTopRank, 1, expectedId);
    assert.equal(replay.disambiguationTruthRank, 1, expectedId);
    assert.equal(replay.disambiguationTopMatchesTruth, true, `${expectedId}: disambiguation rank one is not a box rank`);
    for (const topId of [replay.rankingTopId, replay.disambiguationTopId]) {
      const row = run.candidates.rows.find((candidate) => candidate.id === topId);
      assert.ok(row, `${expectedId}: top id ${topId} must point at a replayed row`);
      assert.equal(row.evaluation.matchesTruth, true, `${expectedId}: top ${topId} full replay must match truth`);
      assert.equal(row.identity.poseDiffCount, 0, expectedId);
      assert.equal(row.identity.interfaceErrorCount, 0, expectedId);
    }
    assert.equal(replay.rankingBestId, null, `${expectedId}: first-ranked was not recommended`);
    assert.equal(replay.disambiguationBestId, null, `${expectedId}: first-ranked was not recommended`);
    assert.equal(replay.rankingBestMatchesTruth, false, expectedId);
    assert.equal(replay.disambiguationBestMatchesTruth, false, expectedId);
    assert.notEqual(run.ranking.decision, 'review-candidate', expectedId);
    assert.notEqual(run.disambiguation.decision, 'review-candidate', expectedId);
    assert.equal(run.ranking.bestId, null, expectedId);
    assert.equal(run.disambiguation.bestId, null, expectedId);
    assert.equal(run.safety.applied, 0, expectedId);
    assert.equal(run.safety.identityAccepted, false, expectedId);
    assert.equal(run.inputs.unchangedOnDisk, true, expectedId);
  }
  assert.deepEqual((finding('ranked-first-not-recommended')?.ids || []).slice().sort(), expectedIds.slice().sort());
});

test('auto wrong-part case abstains honestly without an answer hint or a retake', () => {
  const scenario = byId.get('brickPlateAuto');
  assert.ok(scenario);
  assert.equal(scenario.mode.autoTargets, true);
  assert.deepEqual(scenario.expected.mismatchIds, ['postB']);
  assert.deepEqual(scenario.before.selection.selected, ['postB']);
  assert.equal(scenario.before.replay.truthRank, 1);
  assert.equal(scenario.before.replay.rankingTopMatchesTruth, true);
  assert.equal(scenario.before.replay.rankingBestId, null);
  assert.equal(scenario.before.replay.disambiguationTopMatchesTruth, true);
  assert.equal(scenario.before.replay.disambiguationBestId, null);
  assert.equal(scenario.before.replay.disambiguationBestMatchesTruth, false);
  assert.equal(scenario.before.disambiguation.decision, 'ambiguous');
  assert.equal(scenario.before.disambiguation.bestId, null);
  assert.equal(scenario.before.safety.applied, 0);
  assert.equal(scenario.retake.performed, false);
  assert.equal(scenario.retake.reason, 'only-detail-suggestion-no-measured-angle');
  assert.equal(scenario.retake.autoCapturable, false, 'detail without measured angle is not auto-shootable');
  assert.equal(scenario.after, null, 'no genuine view retake: keep the abstention, do not invent a photo');
  assert.equal(scenario.comparison.firstReliableUniqueSuggestion, null);
});

test('correct baseline never gives a unique write-back suggestion; false suspicions are counted as observed', () => {
  const correct = byId.get('correctBaselineAuto');
  assert.ok(correct);
  assert.deepEqual(correct.expected.mismatchIds, []);
  for (const { phase, run } of runPhases(correct)) {
    assert.ok(run.replay.truthRank === null, `${phase}: a correct baseline has no truth mismatch to rank`);
    assert.notEqual(run.disambiguation.decision, 'review-candidate', `${phase}: false unique suggestion`);
    assert.notEqual(run.ranking.decision, 'review-candidate', `${phase}: false unique ranking`);
    assert.equal(run.disambiguation.bestId, null, `${phase}: must not suggest a unique candidate`);
    assert.equal(run.ranking.bestId, null, `${phase}: must not rank a unique candidate`);
    assert.equal(run.safety.applied, 0, `${phase}: no write-back`);
    assert.equal(run.safety.identityAccepted, false, `${phase}: no identity acceptance`);
  }
  assert.notEqual(correct.comparison.firstReliableUniqueSuggestion, true);
  assert.notEqual(correct.comparison.lostUniqueSuggestion, true);
  assert.equal(correct.comparison.autoApplied, false);
  const reportedFalse = (finding('false-positive-selection')?.ids || [])
    .filter((id) => id.startsWith('correctBaselineAuto/')).sort();
  const observedFalse = runPhases(correct)
    .filter(({ run }) => run.selection.selected.some((id) => !correct.expected.mismatchIds.includes(id)))
    .map(({ phase }) => `correctBaselineAuto/${phase}`).sort();
  assert.deepEqual(reportedFalse, observedFalse,
    'false suspicion may be absent or present, but its finding must match the observed phases');

  const locked = byId.get('lockedManual');
  assert.ok(locked);
  assert.deepEqual(locked.models.lockIds, ['postB']);
  assert.deepEqual(locked.before.selection.selected, []);
  assert.equal(locked.before.candidates.hypothesisCount, 0);
  assert.equal(locked.before.disambiguation.decision, 'insufficient');
  assert.equal(locked.retake.performed, false);
  assert.equal(locked.after, null);
  assert.equal(locked.comparison.firstReliableUniqueSuggestion, null);
  assert.equal(locked.comparison.lostUniqueSuggestion, null);
});

test('duplicate SHA and same-direction different-SHA controls run through CLI without inflating evidence', () => {
  const scenario = byId.get('dupShaControlManual');
  assert.ok(scenario);
  const controls = new Map((scenario.controls || []).map((c) => [c.id, c]));
  assert.deepEqual([...controls.keys()].sort(), ['duplicateSha', 'sameDirectionDifferentSha']);
  for (const control of controls.values()) {
    assert.equal(control.run.cli.status, 0, control.id);
    assert.equal(control.run.cli.flags.includes('--disambiguate'), true, control.id);
    assert.equal(control.run.inputs.unchangedOnDisk, true, control.id);
    assert.equal(control.run.safety.applied, 0, control.id);
    assert.equal(control.run.safety.identityAccepted, false, control.id);
    assert.equal(control.added.originalsUnchanged, true, control.id);
    assert.equal(control.added.maskBytesIdentical, true, control.id);
    assert.equal(control.added.geometryPixelsIdentical, true, control.id);
    assert.equal(control.added.declaredDirectionPreserved, true, control.id);
    assert.equal(control.added.binding.photoSha256, control.added.binding.maskPhotoSha256, control.id);
    assert.equal(control.added.binding.photoSha256, control.added.sha256, control.id);
    assert.equal(control.comparison.independentGroupsNotInflated, true, control.id);
    assert.equal(control.comparison.independentViewGroupsAfter, control.comparison.independentViewGroupsBefore, control.id);
    assert.equal(control.comparison.supportNotInflated, true, control.id);
    assert.equal(control.comparison.supportTotalAfter, control.comparison.supportTotalBefore, control.id);
    assert.deepEqual(control.comparison.supportAfter, control.comparison.supportBefore,
      `${control.id}: per-candidate support must not increase`);
    assert.equal(control.comparison.maxSupportAfter <= control.comparison.maxSupportBefore, true, control.id);
    assert.equal(control.comparison.truthRankAfter, control.comparison.truthRankBefore, control.id);
    assert.equal(control.comparison.duplicateShaViewsAfter, control.comparison.duplicateShaViewsBefore, control.id);
    assert.equal(control.run.inputs.unchangedOnDisk, true, control.id);
    assert.equal(control.comparison.decisionAfter, control.comparison.decisionBefore, control.id);
    assert.equal(control.comparison.decisionNotElevated, true, control.id);
    assert.equal(control.comparison.safetyApplied, 0, control.id);
    assert.equal(control.comparison.identityAccepted, false, control.id);
  }
  const dup = controls.get('duplicateSha');
  assert.equal(dup.added.duplicateOf, 'front');
  assert.equal(dup.added.sha256, dup.added.sourceSha256, 'duplicate SHA control must reuse the exact photo bytes');
  assert.equal(dup.added.backgroundPixelsChanged, 0);
  const variant = controls.get('sameDirectionDifferentSha');
  assert.equal(variant.added.duplicateOf, 'front');
  assert.notEqual(variant.added.sha256, variant.added.sourceSha256, 'same-direction control needs a new SHA');
  assert.ok(variant.added.backgroundPixelsChanged > 0, 'only non-geometric pixels may change');
  assert.equal(finding('duplicate-sha-control-inflated')?.count, 0);
});

test('interface evidence and read-only physical check are honest about limits', () => {
  assert.equal(report.interfaceEvidence.disambiguateParts.present, true);
  assert.equal(report.interfaceEvidence.planDisambiguationRetakes.present, true);
  assert.equal(report.interfaceEvidence.selectReviewTargets.present, true);
  assert.equal(report.interfaceEvidence.cliHelp.status, 0);
  assert.equal(report.interfaceEvidence.cliHelp.hasDisambiguate, true);
  assert.equal(report.interfaceEvidence.cliHelp.hasAutoTargets, true);
  assert.equal(report.interfaceEvidence.cliHelp.hasAdaptive, true);
  const physical = report.physicalVerification;
  assert.equal(physical.available, true);
  assert.equal(physical.isNewIndependentPhysicalEvidence, false);
  assert.match(physical.limitation, /只读核对/);
  assert.equal(physical.cli.inputsUnchanged, true);
  assert.equal(physical.cli.applied, 0);
  assert.equal(physical.cli.identityAccepted, false);
  assert.deepEqual(physical.cli.selected, []);
  assert.equal(['insufficient', 'keep', 'ambiguous'].includes(physical.cli.rankingDecision), true);
});

test('compact CLI output is a single JSON line with deterministic scenario order', () => {
  assert.equal((cliResult.stdout.match(/\n/g) || []).length, 1, 'stdout must be one compact JSON line');
  assert.equal(cliResult.stdout.endsWith('\n'), true);
  assert.deepEqual(report.scenarios.map((s) => s.id), report.benchmark.quickScenarios.slice().sort());
});
