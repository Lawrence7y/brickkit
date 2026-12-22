/**
 * Phase 45E — acceptance tests for the independent synthetic end-to-end
 * `review-structure` benchmark (`tools/bench-structure-review.mjs`).
 *
 * These tests drive the benchmark's real CLI runs (quick suite) and assert:
 *  · the fixture is genuinely synthetic, fixed-frame and SHA-bound;
 *  · every returned hypothesis is independently replayed with production
 *    recompute + strict validate + pose/connector checks, one-to-one against
 *    hidden truth (no part reuse), with locks and untouched instances preserved;
 *  · truncation/budget/weak-evidence honesty (never a unique recommendation
 *    under truncation, zero budget or single/duplicate directions);
 *  · the auto arm never carries answers/--mode/--part-numbers/selected angles;
 *  · the full catalogue covers every required category/arm, and no writeback or
 *    path leak is observed.
 *
 * Nothing here relaxes a production threshold or modifies production code.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  runBenchmark,
  SUITES,
  REQUIRED_CATEGORIES,
  SCENES,
  FORMAT,
} from '../tools/bench-structure-review.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requiresCli = () => {
  if (process.env.PHASE45_SKIP_REAL_CLI === '1') {
    throw new Error('real CLI execution is required; skipping or faking success is not allowed');
  }
};

let quickReport = null;
async function getQuickReport() {
  if (!quickReport) {
    requiresCli();
    quickReport = await runBenchmark({ suite: 'quick' });
  }
  return quickReport;
}

test('phase45 catalog covers required categories, rebuild shapes and separated arms', () => {
  const catalog = SCENES.map((s) => ({ id: s.id, category: s.category, arm: s.arm, args: s.args }));
  const categories = new Set(catalog.map((s) => s.category));
  for (const required of REQUIRED_CATEGORIES) {
    assert.ok(categories.has(required), `catalog misses required category ${required}`);
  }
  assert.ok(catalog.some((s) => s.id === 'rebuildOneToTwo' && s.category === 'rebuild-1to2' && s.arm === 'restricted'));
  assert.ok(catalog.some((s) => s.id === 'rebuildTwoToOne' && s.category === 'rebuild-2to1' && s.arm === 'restricted'));
  assert.ok(catalog.some((s) => s.id === 'rebuildTwoToTwo' && s.category === 'rebuild-2to2' && s.arm === 'restricted'));
  assert.ok(SUITES.quick.length > 0 && SUITES.full.length > SUITES.quick.length);
  for (const id of SUITES.quick) assert.ok(SUITES.full.includes(id), `quick ${id} must be in full`);

  const quickSet = new Set(SUITES.quick);
  for (const s of catalog) {
    if (s.arm === 'auto') {
      assert.ok(!s.args.includes('--mode'), `${s.id}: auto arm must not pass --mode`);
      assert.ok(!s.args.includes('--part-numbers'), `${s.id}: auto arm must not pass --part-numbers`);
      assert.ok(!s.args.includes('--part-id') && !s.args.includes('--alternatives'), `${s.id}: auto arm must not carry target hints`);
    } else {
      assert.equal(s.arm, 'restricted');
      assert.ok(s.args.includes('--mode') || s.args.includes('--part-numbers'), `${s.id}: restricted arm must use --mode/--part-numbers`);
    }
    if (quickSet.has(s.id)) assert.ok(s.arm === 'auto' || s.arm === 'restricted');
  }
  // Both arms are actually exercised in the quick suite.
  const quickArms = new Set(catalog.filter((s) => quickSet.has(s.id)).map((s) => s.arm));
  assert.ok(quickArms.has('auto') && quickArms.has('restricted'), 'quick suite must separate auto and restricted arms');
});

test('phase45 real-CLI quick benchmark: fixed-frame synthetic projection, independent replay, honest truncation', async () => {
  const report = await getQuickReport();

  // ── top-level methodological/protocol facts ──
  assert.equal(report.synthetic, true);
  assert.equal(report.suite, 'quick');
  assert.equal(report.available, true, 'real CLI must be available for every scenario; missing modules/skips are failures');
  assert.ok(Array.isArray(report.findings) && report.findings.length > 0);
  assert.deepEqual(report.suites.quick, [...SUITES.quick].sort());
  assert.deepEqual(report.suites.full, [...SUITES.full].sort());
  assert.ok(report.methodology.notRealPhotography === true);
  assert.equal(report.methodology.workingSize.w, 224);
  assert.equal(report.methodology.workingSize.h, 224);
  assert.ok(String(report.methodology.photoProjection).includes('LDraw fine triangles'));
  assert.ok(String(report.methodology.photoProjection).includes('createBaselineProjectionFrame'));
  assert.ok(String(report.methodology.arms.auto).includes('no --mode, no --part-numbers'));
  // ── report prose must stay readable and keep the core limitations ──
  assert.equal(typeof report.disclaimer, 'string');
  assert.ok(!report.disclaimer.includes('<path>'), 'disclaimer must not contain a scrub placeholder');
  assert.ok(report.disclaimer.includes('合成'), 'disclaimer must keep the synthetic-scene limitation');
  assert.ok(report.disclaimer.includes('不是实拍') && report.disclaimer.includes('不确认零件身份'), 'disclaimer must keep not-real-photography and identity limitations');
  assert.ok(report.disclaimer.includes('真实光照、纹理、相机误差或人工掩膜'), 'disclaimer must list the non-extrapolation limits with enumeration commas');
  assert.ok(Array.isArray(report.limitations) && report.limitations.length >= 5);
  for (const [i, text] of report.limitations.entries()) {
    assert.equal(typeof text, 'string');
    assert.ok(!text.includes('<path>'), `limitations[${i}] must not contain a scrub placeholder`);
  }
  assert.ok(report.limitations.some((t) => t.includes('不是实拍') && t.includes('不是盲测')), 'limitations must keep the synthetic/not-blind limitation');
  assert.ok(report.limitations.some((t) => t.includes('父件或被移除件的继承估计') && t.includes('颜色不参加结构匹配')), 'limitations must keep the color-estimation limitation');
  assert.ok(report.limitations.some((t) => t.includes('不确认零件身份')), 'limitations must keep the no-identity-confirmation limitation');
  assert.ok(report.limitations.some((t) => t.includes('全局截断以 summary.truncation') && t.includes('当前计数为')), 'limitations must disclose how to read truncation stats with a live count');
  assert.equal(report.summary.temporaryFixtureCleaned, true, 'temporary fixture directory must be cleaned');
  assert.equal(report.summary.protocolIssues.length, 0, `protocol issues must be empty: ${JSON.stringify(report.summary.protocolIssues.slice(0, 5))}`);
  assert.equal(report.summary.safety.allReadOnly, true);
  assert.equal(report.summary.safety.allInputsUnchanged, true);
  assert.equal(report.summary.safety.allAppliedZero, true);
  assert.equal(report.summary.safety.allIdentityAcceptedFalse, true);
  assert.equal(report.summary.safety.leakAuditIssues, 0, 'no path/frame/buffer leaks in the CLI report');
  assert.deepEqual(report.summary.recommendations.misrecommendations, [], 'quick suite must not contain a misrecommendation');
  assert.equal(report.summary.hypotheses.replayValid, report.summary.hypotheses.replayRows);
  assert.equal(report.summary.hypotheses.replayFailed, 0);
  assert.equal(report.summary.hypotheses.addSnapVerified, report.summary.hypotheses.replayRows);
  assert.equal(report.summary.hypotheses.lockedRespected, report.summary.hypotheses.replayRows);

  // ── raw JSON contains no absolute repo/temp path ──
  const jsonText = JSON.stringify(report);
  const escapedRoot = JSON.stringify(ROOT).slice(1, -1);
  const escapedTmp = JSON.stringify(os.tmpdir()).slice(1, -1);
  assert.ok(!jsonText.includes(escapedRoot), 'report must not leak the repository absolute path');
  assert.ok(!jsonText.includes(escapedTmp), 'report must not leak the OS temp path');
  assert.ok(!/[A-Za-z]:\\\\/.test(jsonText), 'report must not leak drive-absolute paths');

  assert.equal(report.scenarios.length, SUITES.quick.length);
  const byId = new Map(report.scenarios.map((s) => [s.id, s]));
  const allowedDirections = new Set(['0:20', '90:20', '180:20', '270:20']);

  for (const s of report.scenarios) {
    assert.equal(s.synthetic, true, `${s.id}: scenario must be marked synthetic`);
    assert.equal(s.cli.status, 0, `${s.id}: CLI exit must be 0`);
    assert.equal(s.cli.parseOk, true, `${s.id}: CLI must emit JSON`);
    assert.equal(s.cli.ok, true, `${s.id}: report.ok must be true`);
    assert.equal(s.cli.format, FORMAT, `${s.id}: CLI format`);
    assert.deepEqual(s.cli.errors, [], `${s.id}: CLI errors must be empty`);
    assert.equal(s.inputs.allFixtureBytesUnchanged, true, `${s.id}: inputs must be unchanged`);
    assert.equal(s.inputs.tempFixtureCleaned, true, `${s.id}: temp fixture must be cleaned`);
    assert.equal(s.safety.applied, 0, `${s.id}: applied must be 0`);
    assert.equal(s.safety.identityAccepted, false, `${s.id}: identityAccepted must be false`);
    assert.equal(s.safety.readOnly, true, `${s.id}: must be read-only`);
    assert.deepEqual(s.protocolIssues, [], `${s.id}: no protocol issues`);

    // fixed-frame synthetic photo generation + SHA dual binding
    assert.equal(s.inputs.photos.synthetic, true);
    assert.equal(s.inputs.photos.notRealPhotography, true);
    assert.equal(s.inputs.photos.bindingOk, true, `${s.id}: photo/mask SHA bindings must verify`);
    assert.ok(s.inputs.photos.shaBindings.length >= 1, `${s.id}: at least one photo`);
    for (const binding of s.inputs.photos.shaBindings) {
      assert.match(binding.sha256, /^[0-9a-f]{64}$/);
      assert.match(binding.maskSha256, /^[0-9a-f]{64}$/);
      assert.equal(binding.photoShaMatchesFile, true);
      assert.equal(binding.maskShaMatchesFile, true);
      assert.equal(binding.maskPhotoShaMatchesPhoto, true);
    }
    for (const view of s.inputs.photos.views) {
      assert.ok(allowedDirections.has(`${view.az}:${view.el}`), `${s.id}: view uses declared fixed direction ${view.az}:${view.el}`);
    }

    // budget/evaluation integer sanity
    const solver = s.stats.stageSummary.solver;
    assert.ok(Number.isInteger(solver.evaluated) && solver.evaluated >= 0 && solver.evaluated <= s.hypotheses.maxTrials,
      `${s.id}: solver evaluated must be an integer within budget`);
    assert.ok(s.hypotheses.count <= s.hypotheses.maxTrials, `${s.id}: hypotheses must respect maxTrials`);

    // independent replay of every real candidate
    assert.equal(s.replay.rows.length, s.hypotheses.count, `${s.id}: every hypothesis must be replayed`);
    for (const row of s.replay.rows) {
      assert.equal(row.replayOk, true, `${s.id}/${row.id}: independent replay must pass`);
      assert.equal(row.recomputeOk, true);
      assert.equal(row.strictValidOk, true);
      assert.equal(row.addSnapOk, true, `${s.id}/${row.id}: added part snap/interface must verify`);
      assert.equal(row.lockedRespected, true, `${s.id}/${row.id}: locked instances must be preserved`);
      assert.equal(row.untouchedPreserved, true, `${s.id}/${row.id}: untouched instances must be preserved`);
      assert.equal(row.untouchedContactsPreserved, true, `${s.id}/${row.id}: untouched contacts must be preserved`);
      assert.equal(row.noDuplicateAddedId, true, `${s.id}/${row.id}: added ids must not collide`);
      if (row.truthMatch) {
        assert.equal(row.samePhysicalMultiset, true, `${s.id}/${row.id}: truth match requires equal part multiset`);
        assert.equal(row.poseDiffCount, 0, `${s.id}/${row.id}: truth match requires zero pose diffs`);
        assert.equal(row.interfaceErrorCount, 0, `${s.id}/${row.id}: truth match requires zero interface errors`);
      }
    }
    assert.equal(s.replay.allReplayOk, true);
    assert.equal(s.replay.allStrictValid, true);
    assert.equal(s.replay.allAddSnapOk, true);
    assert.equal(s.replay.allLockedRespected, true);
    assert.equal(s.replay.allUntouchedPreserved, true);

    // ranking/top-level consistency and truncation honesty
    assert.equal(s.ranking.uniquePresent, s.ranking.decision === 'review-candidate');
    if (s.ranking.uniquePresent) {
      assert.ok(typeof s.ranking.bestId === 'string');
      assert.equal(s.ranking.bestId, s.ranking.ranked[0]?.id, `${s.id}: unique id must equal top ranked`);
      const top = s.ranking.ranked[0];
      assert.ok(top.support >= 2 && top.regress === 0 && top.netPixels > 0, `${s.id}: unique recommendation thresholds`);
      const tr = s.stats.truncation;
      assert.ok(!(tr.global || tr.solver || tr.evidence || tr.ranking || tr.trialsTruncated || tr.domainOmittedPositive || tr.evidenceOmittedPositive),
        `${s.id}: unique recommendation is forbidden under any truncation signal`);
    } else {
      assert.equal(s.ranking.decision !== 'review-candidate' || s.ranking.uniquePresent, true);
      if (s.ranking.decision !== 'review-candidate') assert.equal(s.ranking.bestId, null, `${s.id}: non-candidate decision must have bestId null`);
    }
    if (s.stats.truncation.global) {
      assert.equal(s.ranking.bestId, null, `${s.id}: global truncation must force bestId null`);
      assert.notEqual(s.ranking.decision, 'review-candidate', `${s.id}: global truncation must not remain review-candidate`);
    }
  }

  // ── specific scenario semantics ──
  const extraRemove = byId.get('extraPartRemove');
  assert.equal(extraRemove.arm, 'restricted');
  assert.ok(extraRemove.cli.flags.includes('--mode') && extraRemove.cli.flags.includes('remove'));
  assert.ok(extraRemove.replay.rows.length >= 1, 'restricted extra-part scenario must contain a real non-empty candidate');
  assert.ok(extraRemove.truth.truthCandidateIds.length >= 1, 'truth candidate must be recovered for the restricted extra-part scene');
  assert.equal(extraRemove.truth.truthFirstRank, 1, 'truth must be the first matching candidate in ranking');
  const extraTruthRow = extraRemove.replay.rows.find((r) => r.truthMatch);
  assert.ok(extraTruthRow, 'at least one replayed extra-part candidate must equal truth');
  assert.ok(extraTruthRow.removeIds.includes('x') && extraTruthRow.added.length === 0, 'truth candidate for extra-part is the pure removal of x');
  assert.equal(extraRemove.truth.recovered.recoveredRemovedIds.includes('x'), true);
  assert.equal(extraRemove.truth.recovered.poseDiffCount, 0);
  assert.equal(extraRemove.truth.recovered.interfaceErrorCount, 0);

  const extraAuto = byId.get('extraPartAuto');
  assert.equal(extraAuto.arm, 'auto');
  assert.ok(!extraAuto.cli.flags.includes('--mode') && !extraAuto.cli.flags.includes('--part-numbers'));
  assert.ok(extraAuto.hypotheses.count > 0, 'auto arm must produce real non-empty candidates');
  assert.equal(extraAuto.replay.allReplayOk, true);
  assert.equal(extraAuto.replay.allStrictValid, true);
  assert.ok(extraAuto.truth.truthCandidateIds.length >= 1 && extraAuto.truth.truthFirstRank === 1,
    'auto arm truth candidate should be recovered and ranked first');
  const autoSolver = extraAuto.stats.stageSummary.solver;
  assert.equal(autoSolver.domain.used, true);
  assert.equal(autoSolver.domain.exhaustive, false, 'automatic domain is bounded, never exhaustive');
  assert.ok(autoSolver.domain.omittedByScope > 0, 'automatic domain must disclose bounded omissions');
  assert.equal(autoSolver.truncated, true, 'automatic domain must disclose truncation');
  assert.equal(extraAuto.stats.truncation.global, true);
  assert.equal(extraAuto.ranking.bestId, null, 'bounded auto arm must not emit a unique recommendation');

  const missingAdd = byId.get('missingPartAdd');
  assert.equal(missingAdd.arm, 'restricted');
  assert.ok(missingAdd.cli.flags.includes('--mode') && missingAdd.cli.flags.includes('add'));
  assert.ok(missingAdd.cli.flags.includes('--part-numbers') && missingAdd.cli.flags.includes('3004'));
  assert.ok(missingAdd.hypotheses.count > 0);
  assert.equal(missingAdd.truth.truthFirstRank, 1, 'restricted missing add must find truth as first matching candidate');
  const missTruth = missingAdd.truth.recovered;
  assert.ok(missTruth && missTruth.recoveredAdded.some((a) => a.part === '3004' && a.truthId === 't0'));
  assert.equal(missTruth.poseDiffCount, 0);
  assert.equal(missTruth.interfaceErrorCount, 0);
  assert.ok(missTruth.colorMismatchCount >= 0, 'color comparison is reported as a limitation only');

  const missingAuto = byId.get('missingPartAuto');
  if (missingAuto) {
    assert.equal(missingAuto.arm, 'auto');
    assert.ok(!missingAuto.cli.flags.includes('--mode') && !missingAuto.cli.flags.includes('--part-numbers'));
  }
  // quick does not include missingPartAuto; full catalogue does.
  assert.ok(SUITES.full.includes('missingPartAuto'));

  const correct = byId.get('correctBaseline');
  assert.equal(correct.arm, 'auto');
  assert.equal(correct.hypotheses.count, 0, 'correct baseline must not produce structural-change candidates');
  assert.equal(correct.ranking.decision, 'insufficient');
  assert.equal(correct.ranking.bestId, null);
  assert.ok(!correct.truth.truthCandidateIds.length);

  const locked = byId.get('lockedTarget');
  assert.equal(locked.arm, 'restricted');
  assert.ok(locked.hints.removeIds.includes('x'), 'evidence may flag the locked brick as a suspect');
  assert.equal(locked.hypotheses.count, 0, 'locked target must not yield any structural candidate');
  assert.equal(locked.ranking.decision, 'insufficient');
  assert.equal(locked.ranking.bestId, null);
  assert.equal(locked.replay.allLockedRespected, true);

  const single = byId.get('singleView');
  assert.equal(single.arm, 'restricted');
  assert.equal(single.ranking.bestId, null);
  assert.notEqual(single.ranking.decision, 'review-candidate');

  const dup = byId.get('duplicateDirection');
  assert.equal(dup.arm, 'restricted');
  const ctrl = dup.inputs.photos.directionControl;
  assert.ok(ctrl, 'duplicate-direction control record required');
  assert.equal(ctrl.kind, 'same-direction-different-sha-control');
  assert.equal(ctrl.declaredDirectionPreserved, true);
  assert.equal(ctrl.maskBytesIdentical, true);
  assert.equal(ctrl.foregroundGeometryIdentical, true);
  assert.equal(ctrl.photoShaDiffers, true);
  assert.ok(ctrl.backgroundPixelsChanged > 0);
  assert.equal(dup.ranking.bestId, null, 'duplicate same-direction views must never yield unique recommendation');
  assert.notEqual(dup.ranking.decision, 'review-candidate');

  const zero = byId.get('zeroBudget');
  assert.equal(zero.arm, 'restricted');
  assert.equal(zero.stats.stageSummary.solver.skipped, true);
  assert.equal(zero.stats.stageSummary.solver.skipReason, 'zero-budget');
  assert.equal(zero.hypotheses.count, 0);
  assert.equal(zero.ranking.decision, 'insufficient');
  assert.equal(zero.ranking.bestId, null);
  assert.ok(zero.cli.flags.includes('--max-trials') && zero.cli.flags.includes('0'));

  const small = byId.get('smallBudgetTruncated');
  assert.equal(small.arm, 'restricted');
  assert.equal(small.stats.stageSummary.solver.trialsTruncated, true, 'small budget must disclose trial truncation');
  assert.equal(small.stats.stageSummary.solver.truncated, true);
  assert.ok(small.stats.stageSummary.solver.evaluated >= 1 && small.stats.stageSummary.solver.evaluated <= 2);
  assert.ok(small.hypotheses.count <= 2);
  assert.equal(small.stats.truncation.global, true);
  assert.equal(small.ranking.bestId, null, 'truncated small budget must not give a unique recommendation');
  assert.notEqual(small.ranking.decision, 'review-candidate');

  // ── no false truncation: global truncation must be backed by a real stage/omission signal ──
  const falseGlobalFinding = report.findings.find((f) => f.code === 'global-truncated-without-stage-truncation');
  assert.ok(falseGlobalFinding, 'findings must carry the false-global-truncation counter');
  assert.equal(falseGlobalFinding.count, 0, 'no false global truncation may be observed');
  assert.deepEqual(falseGlobalFinding.ids, []);
  assert.deepEqual(report.summary.truncation.falseGlobalSuspect, [], 'summary must not flag any false global truncation');
  for (const s of report.scenarios) {
    const tr = s.stats.truncation;
    assert.equal(tr.falseGlobalSuspect, false, `${s.id}: per-scenario false global suspect must be false`);
    if (tr.global) {
      assert.ok(tr.solver || tr.evidence || tr.ranking || tr.trialsTruncated || tr.domainOmittedPositive || tr.evidenceOmittedPositive,
        `${s.id}: global truncation must be backed by a real stage/omission signal`);
    }
  }

  // ── restricted unique suggestions actually covered by quick must be truth-correct ──
  const restrictedUniques = report.scenarios.filter((s) => s.arm === 'restricted' && s.ranking.uniquePresent);
  assert.ok(restrictedUniques.length >= 2, 'quick must cover at least two restricted unique suggestions');
  for (const s of restrictedUniques) {
    assert.equal(s.ranking.uniqueSuggestionMatchesTruth, true, `${s.id}: restricted unique must match truth`);
    assert.equal(s.ranking.misrecommendation, false, `${s.id}: restricted unique must not be a misrecommendation`);
    assert.ok(s.truth.truthCandidateIds.includes(s.ranking.bestId), `${s.id}: unique bestId must be a truth candidate`);
    assert.ok(s.truth.recovered, `${s.id}: unique suggestion must disclose recovered truth`);
    assert.equal(s.truth.recovered.poseDiffCount, 0, `${s.id}: recovered truth must have zero pose diffs`);
    assert.equal(s.truth.recovered.interfaceErrorCount, 0, `${s.id}: recovered truth must have zero interface errors`);
    const tr = s.stats.truncation;
    assert.ok(!(tr.global || tr.solver || tr.evidence || tr.ranking || tr.trialsTruncated || tr.domainOmittedPositive || tr.evidenceOmittedPositive),
      `${s.id}: a unique suggestion is forbidden under any truncation signal`);
  }
  const removeUnique = restrictedUniques.find((s) => s.id === 'extraPartRemove');
  assert.ok(removeUnique, 'quick must include the restricted extra-part remove unique');
  assert.deepEqual(removeUnique.truth.recovered.recoveredRemovedIds, ['x'], 'pure-removal truth ids must be disclosed');
  assert.deepEqual(removeUnique.truth.recovered.recoveredAdded, [], 'pure removal must add nothing');
  const addUnique = restrictedUniques.find((s) => s.id === 'missingPartAdd');
  assert.ok(addUnique, 'quick must include the restricted missing-part add unique');
  assert.ok(addUnique.truth.recovered.recoveredAdded.some((a) => a.part === '3004' && a.truthId === 't0'), 'added part must map to hidden truth');
  assert.ok(Number.isInteger(addUnique.truth.recovered.colorMismatchCount), 'color mismatch count must be disclosed even for a truth match');
  assert.ok(Array.isArray(addUnique.truth.recovered.colorMismatchSample), 'color mismatch sample must be disclosed');

  // ── rank1 is never proof of uniqueness ──
  const truncatedRank1 = report.scenarios.filter((s) => s.truth.truthFirstRank === 1 && s.stats.truncation.global);
  assert.ok(truncatedRank1.length >= 1, 'quick must include a truth-first-rank scenario under real truncation');
  for (const s of truncatedRank1) {
    assert.equal(s.ranking.uniquePresent, false, `${s.id}: rank1 under real truncation must not be a unique suggestion`);
    assert.equal(s.ranking.bestId, null, `${s.id}: rank1 under real truncation must have bestId null`);
    assert.notEqual(s.ranking.decision, 'review-candidate', `${s.id}: rank1 under real truncation must not be review-candidate`);
  }

  // ── restricted add color disclosure: color is estimated, not recovered, and not part of structural match ──
  const missAddRec = missingAdd.truth.recovered;
  assert.equal(missAddRec.colorMismatchCount, 1, 'restricted missing-add truth row must disclose its estimated-color mismatch');
  assert.equal(missAddRec.colorMismatchSample[0]?.candidateColor, 1);
  assert.equal(missAddRec.colorMismatchSample[0]?.truthColor, 4);
  assert.equal(missAddRec.poseDiffCount, 0, 'color mismatch must not be counted as a structural/pose mismatch');
  assert.equal(missAddRec.interfaceErrorCount, 0, 'color mismatch must not be counted as an interface mismatch');

  // arm-separated summary counts and non-empty replay proof in quick
  assert.ok(report.summary.armCounts.auto >= 1 && report.summary.armCounts.restricted >= 2);
  assert.ok(report.summary.hypotheses.total > 0);
  assert.ok(report.summary.hypotheses.replayValid > 0);
  assert.ok(report.summary.hypotheses.scenariosWithCandidates >= 3);
  assert.ok(report.summary.truth.scenariosWithTruthCandidate.length >= 1);
  assert.equal(report.summary.truncation.trialsTruncated.length >= 1, true);
  assert.ok(report.summary.hypotheses.replayRows === report.summary.hypotheses.replayValid);

  // selected candidate shapes must cover the required atomic families in the full catalog
  const fullCatalog = new Map(SCENES.map((s) => [s.id, s]));
  assert.ok(fullCatalog.has('rebuildOneToTwo') && fullCatalog.has('rebuildTwoToOne') && fullCatalog.has('rebuildTwoToTwo'));
});
