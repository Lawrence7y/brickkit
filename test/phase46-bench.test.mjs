/**
 * Phase 46 F — acceptance tests for the independent synthetic end-to-end
 * benchmark `tools/bench-structure-extended.mjs` (default vs --extended).
 *
 * These tests drive the real CLI through the benchmark's quick suite and assert
 * high-value properties:
 *  · every scenario runs both arms on the SAME input bytes, part-number domain
 *    constraint and trial budget, and both arms stay read-only;
 *  · automatic part-number domains are never silently turned into explicit
 *    domains;
 *  · every returned hypothesis is independently replayed and matched one-to-one
 *    against the hidden truth (pose, snap, connectors, untouched instances);
 *  · colour evidence corrects an inherited wrong colour only with independent
 *    support, abstains on view conflict / placeholders / duplicate directions,
 *    never produces a truth misjudgment and never upgrades the structure result;
 *  · camera retake claims, indistinguishable/low-difference pairs, clipping
 *    border pixels and candidate off-canvas counts are independently re-projected
 *    with production geometry before being trusted;
 *  · unique recommendations only appear without any truncation signal and must
 *    match the hidden truth; the benchmark never hides misses or truncation.
 *
 * No production threshold, catalogue, fixture or source module is modified.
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
  GENERATOR,
} from '../tools/bench-structure-extended.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requiresCli = () => {
  if (process.env.PHASE46_SKIP_REAL_CLI === '1') {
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

const byId = (report) => new Map(report.scenarios.map((s) => [s.id, s]));
const truncationSignals = (arm) => {
  const tr = arm.stats.truncation;
  return Boolean(tr.global || tr.solver || tr.evidence || tr.ranking || tr.trialsTruncated
    || tr.enumerationTruncated || tr.domainOmittedPositive || tr.evidenceOmittedPositive
    || tr.cameraTruncated || tr.colorTruncated || tr.diagnosticsTruncated);
};

test('phase46 catalog covers all required categories, fixed views, auto/explicit domains and quick/full split', () => {
  const catalog = SCENES.map((s) => ({ id: s.id, category: s.category, args: s.args, size: s.size, colorMode: s.colorMode, declaredRoll: s.declaredRoll }));
  const categories = new Set(catalog.map((s) => s.category));
  for (const required of REQUIRED_CATEGORIES) {
    assert.ok(categories.has(required), `catalog misses required category ${required}`);
  }
  const expectedIds = [
    'colorAddPositive', 'colorConflictNegative', 'colorPlaceholderNegative',
    'colorDuplicatePositive', 'colorDuplicateNegative', 'outsideLegacyAutoRecall',
    'combinationAmbiguityRebuild', 'clippingEdge', 'rollRiskUndeclared',
    'rollDeclaredControl', 'zeroBudgetExtended', 'smallBudgetTruncatedExtended',
  ];
  for (const id of expectedIds) assert.ok(SCENES.some((s) => s.id === id), `catalog misses scenario ${id}`);
  assert.ok(SUITES.quick.length >= 4 && SUITES.full.length === SCENES.length);
  for (const id of SUITES.quick) assert.ok(SUITES.full.includes(id), `quick ${id} must be in full`);
  const quickCategories = new Set(SCENES.filter((s) => SUITES.quick.includes(s.id)).map((s) => s.category));
  for (const required of ['color-correct', 'color-conflict', 'outside-legacy-add', 'combination-ambiguity', 'roll-risk', 'roll-control']) {
    assert.ok(quickCategories.has(required), `quick suite must cover ${required}`);
  }
  for (const required of ['color-placeholder', 'color-duplicate-positive', 'color-duplicate-negative', 'clipping-edge', 'zero-budget', 'small-budget']) {
    assert.ok(categories.has(required), `full suite must cover ${required}`);
  }

  const allowedDirs = new Set(['0:8', '90:8', '180:8', '270:8', '0:20', '90:20', '180:20', '270:20']);
  let autoCount = 0;
  let explicitCount = 0;
  for (const s of SCENES) {
    assert.ok(!s.args.includes('--extended'), `${s.id}: scene args must not pre-include --extended (the benchmark adds it for the extended arm)`);
    assert.ok([96, 224].includes(s.size), `${s.id}: unexpected fixture size ${s.size}`);
    assert.ok(['flat', 'color', 'gray'].includes(s.colorMode), `${s.id}: unexpected color mode ${s.colorMode}`);
    assert.ok(s.declaredRoll === null || s.declaredRoll === 0, `${s.id}: declaredRoll must be null or a truthful synthetic 0`);
    assert.ok(Array.isArray(s.views) && s.views.length >= 2, `${s.id}: at least two fixed views`);
    for (const v of s.views) {
      assert.ok(allowedDirs.has(`${v.az}:${v.el}`), `${s.id}: view ${v.id} uses non-fixed direction ${v.az}:${v.el}`);
    }
    if (s.args.includes('--part-numbers')) {
      explicitCount += 1;
      assert.ok(s.args.includes('--mode'), `${s.id}: explicit domain scenes should state a mode`);
    } else {
      autoCount += 1;
    }
    assert.ok(s.args.includes('--max-trials'), `${s.id}: every scene states an explicit trial budget`);
  }
  assert.ok(autoCount >= 2 && explicitCount >= 2, 'catalog must cover automatic and explicit part-number domains');
  assert.equal(GENERATOR, 'phase46-structure-extended-bench/1');
  assert.equal(FORMAT, 'brickkit-review-structure/1');
});

test('phase46 real-CLI quick benchmark: default vs --extended on identical bytes, independent truth/colour/camera verification', async () => {
  const report = await getQuickReport();
  const quickCount = SUITES.quick.length;

  // ── top-level methodological facts ──
  assert.equal(report.generator, GENERATOR);
  assert.equal(report.suite, 'quick');
  assert.equal(report.synthetic, true);
  assert.equal(report.available, true, 'real CLI must be available for every scenario');
  assert.deepEqual(report.suites.quick, [...SUITES.quick].sort());
  assert.deepEqual(report.suites.full, [...SUITES.full].sort());
  assert.equal(report.methodology.notRealPhotography, true);
  assert.ok(String(report.methodology.truthUsage).includes('never passed to the CLI'));
  assert.ok(String(report.methodology.arms.extended).includes('same fixture directory'));
  assert.ok(String(report.methodology.arms.extended).includes('same input bytes'));
  assert.ok(String(report.methodology.arms.extended).includes('same part-number domain constraint'));
  assert.ok(String(report.methodology.arms.extended).includes('same trial budget'));
  assert.ok(String(report.methodology.cameraVerification).includes('independent production fine-triangle re-projection'));
  assert.ok(String(report.methodology.cameraVerification).includes('FRAME_LONG_EDGE'));
  assert.ok(String(report.methodology.colourVerification).includes('hidden truth'));

  // ── prose must stay readable and keep core limitations ──
  assert.equal(typeof report.disclaimer, 'string');
  assert.ok(!report.disclaimer.includes('<path>'));
  for (const token of ['合成', '不是实拍', '不确认零件身份', '同一输入字节', '从不传给 CLI']) {
    assert.ok(report.disclaimer.includes(token), `disclaimer must keep ${token}`);
  }
  assert.ok(Array.isArray(report.limitations) && report.limitations.length >= 5);
  for (const [i, text] of report.limitations.entries()) {
    assert.equal(typeof text, 'string');
    assert.ok(!text.includes('<path>'), `limitations[${i}] must not contain a scrub placeholder: ${text}`);
  }
  assert.ok(report.limitations.some((t) => t.includes('不是实拍') && t.includes('不是盲测')));
  assert.ok(report.limitations.some((t) => t.includes('自动件号域是有界证据筛选')));
  assert.ok(report.limitations.some((t) => t.includes('独立生产投影')));
  assert.ok(report.limitations.some((t) => t.includes('同一输入字节') && t.includes('compare')));

  // ── safety / protocol / comparison aggregate ──
  assert.deepEqual(report.summary.protocolIssues, [], `protocol issues must be empty: ${JSON.stringify(report.summary.protocolIssues.slice(0, 5))}`);
  assert.equal(report.summary.safety.allReadOnly, true);
  assert.equal(report.summary.safety.allInputsUnchanged, true);
  assert.equal(report.summary.safety.allAppliedZero, true);
  assert.equal(report.summary.safety.allIdentityAcceptedFalse, true);
  assert.equal(report.summary.safety.leakAuditIssues, 0);
  assert.equal(report.summary.safety.temporaryFixtureCleaned, true);
  assert.equal(report.summary.compare.scenariosSameInputBytes, quickCount);
  assert.equal(report.summary.compare.scenariosSameArgsExceptExtended, quickCount);
  assert.equal(report.summary.compare.scenariosSameBudget, quickCount);
  assert.equal(report.summary.compare.scenariosSamePartNumberDomainConstraint, quickCount);
  assert.equal(report.summary.compare.defaultNoExtendedFields, quickCount);
  assert.equal(report.summary.compare.extendedHasFields, quickCount);
  assert.deepEqual(report.summary.compare.autoDomainBecameExplicit, []);
  assert.equal(report.summary.compare.autoDomainNotExplicit, report.summary.compare.autoScenes);
  assert.ok(report.summary.compare.autoScenes >= 2);
  assert.deepEqual(report.summary.compare.extendedGainedTruth, ['outsideLegacyAutoRecall']);
  assert.deepEqual(report.summary.compare.extendedLostTruth, []);

  // ── no absolute path / temp path leaks in the raw JSON ──
  const jsonText = JSON.stringify(report);
  const escapedRoot = JSON.stringify(ROOT).slice(1, -1);
  const escapedTmp = JSON.stringify(os.tmpdir()).slice(1, -1);
  assert.ok(!jsonText.includes(escapedRoot), 'report must not leak the repository absolute path');
  assert.ok(!jsonText.includes(escapedTmp), 'report must not leak the OS temp path');
  assert.ok(!/[A-Za-z]:\\\\/.test(jsonText), 'report must not leak drive-absolute paths');
  assert.ok(!jsonText.includes('<path>'), 'report must not contain scrub placeholders');

  // ── aggregate camera/colour honesty ──
  const cam = report.summary.camera;
  assert.ok(cam.scenariosWithCamera === quickCount);
  assert.equal(cam.borderMismatches, 0, 'camera photo-border claims must match the fixture masks');
  assert.equal(cam.overflowChecks, cam.overflowSignMatches, 'every candidate overflow claim must be independently confirmed');
  assert.ok(cam.overflowChecks > 0);
  assert.ok(cam.retakePairsReported > 0);
  assert.equal(cam.retakePairsUnverified, 0, 'every retake focus-pair claim must be independently verified');
  assert.equal(cam.retakePairsVerified, cam.retakePairsReported);
  assert.equal(cam.lowDifferencePairsReported, 1);
  assert.equal(cam.lowDifferencePairsVerified, 1);
  assert.ok(cam.retakesByAction['add-padding'] > 0);
  assert.ok(cam.retakesByAction['calibrate-roll'] > 0);
  assert.ok(cam.retakesByAction['shoot-new-direction'] > 0);
  assert.ok(cam.viewsRollUndeclaredUnstable >= 1);
  assert.ok(cam.viewsMeasuredLocked >= 4);

  const col = report.summary.color;
  assert.equal(col.scenariosWithColorEvidence, quickCount);
  assert.equal(col.misjudgments, 0, 'colour evidence must not misjudge the truth candidate colour');
  assert.ok(col.corrections >= 1, 'colour evidence must correct at least one inherited wrong colour');
  assert.ok(col.abstentions >= 2, 'colour evidence must abstain on conflict / flat-placeholder scenes');
  assert.ok((col.truthReasonCounts['view-conflict'] || 0) >= 1);

  assert.deepEqual(report.summary.recommendations.default.misrecommendations, []);
  assert.deepEqual(report.summary.recommendations.extended.misrecommendations, []);
  assert.ok(report.summary.recommendations.extended.unique.length >= 3);
  for (const row of report.summary.recommendations.extended.unique) {
    assert.equal(row.matchesTruth, true, `${row.id}: quick unique recommendation must match hidden truth`);
  }

  const findingsByCode = new Map(report.findings.map((f) => [f.code, f]));
  for (const code of ['protocol-issue', 'input-changed', 'auto-domain-became-explicit', 'extended-camera-retake-unverified', 'extended-color-truth-misjudgment']) {
    assert.ok(findingsByCode.has(code), `findings must carry ${code}`);
    assert.equal(findingsByCode.get(code).count, 0, `${code} must be 0 in the quick suite`);
  }
  assert.ok(findingsByCode.get('extended-gained-truth').ids.includes('outsideLegacyAutoRecall'));
  assert.ok(findingsByCode.get('extended-color-truth-correction').ids.includes('colorAddPositive'));

  assert.equal(report.scenarios.length, quickCount);
  const allowedDirections = new Set(['0:8', '90:8', '180:8', '270:8', '0:20', '90:20', '180:20', '270:20']);
  for (const s of report.scenarios) {
    assert.equal(s.synthetic, true, `${s.id}: scenario must be marked synthetic`);
    assert.deepEqual(s.protocolIssues, [], `${s.id}: no protocol issues`);
    assert.equal(s.inputs.allFixtureBytesUnchanged, true, `${s.id}: inputs must be unchanged`);
    assert.equal(s.inputs.tempFixtureCleaned, true, `${s.id}: temp fixture must be cleaned`);
    assert.equal(s.inputs.beforeDigest, s.inputs.afterDefaultDigest, `${s.id}: default arm must not change fixture bytes`);
    assert.equal(s.inputs.afterDefaultDigest, s.inputs.afterExtendedDigest, `${s.id}: extended arm must not change fixture bytes`);
    assert.equal(s.inputs.photos.bindingOk, true, `${s.id}: photo/mask dual SHA binding must verify`);
    assert.equal(s.inputs.photos.synthetic, true);
    assert.equal(s.inputs.photos.notRealPhotography, true);
    for (const binding of s.inputs.photos.shaBindings) {
      assert.match(binding.sha256, /^[0-9a-f]{64}$/);
      assert.match(binding.maskSha256, /^[0-9a-f]{64}$/);
      assert.equal(binding.photoShaMatchesFile, true);
      assert.equal(binding.maskShaMatchesFile, true);
      assert.equal(binding.maskPhotoShaMatchesPhoto, true);
    }
    for (const v of s.inputs.photos.views) assert.ok(allowedDirections.has(`${v.az}:${v.el}`), `${s.id}: fixed view direction`);
    assert.equal(s.safety.readOnly, true);
    assert.equal(s.safety.leakAuditIssues, 0);

    assert.equal(s.compare.sameArgsExceptExtended, true, `${s.id}: arms must differ only by --extended`);
    assert.equal(s.compare.sameInputBytes, true, `${s.id}: arms must share input bytes`);
    assert.equal(s.compare.sameBudget, true, `${s.id}: arms must share the trial budget`);
    assert.equal(s.compare.samePartNumberDomainConstraint, true, `${s.id}: arms must share the part-number domain constraint`);
    assert.equal(s.compare.defaultNoExtendedFields, true, `${s.id}: default arm must not expose extended fields`);
    assert.equal(s.compare.extendedHasFields, true, `${s.id}: extended arm must expose camera/colorEvidence/diagnostics`);

    for (const armName of ['default', 'extended']) {
      const arm = s.arms[armName];
      assert.equal(arm.cli.status, 0, `${s.id}/${armName}: CLI exit must be 0`);
      assert.equal(arm.cli.parseOk, true);
      assert.equal(arm.cli.ok, true);
      assert.equal(arm.cli.format, FORMAT);
      assert.deepEqual(arm.cli.errors, []);
      assert.equal(arm.safety.applied, 0);
      assert.equal(arm.safety.identityAccepted, false);
      assert.equal(arm.safety.leakAuditIssues, 0);

      const solver = arm.stats.stageSummary.solver;
      assert.ok(Number.isInteger(solver.evaluated) && solver.evaluated >= 0 && solver.evaluated <= arm.hypotheses.maxTrials,
        `${s.id}/${armName}: evaluated must be within budget`);
      assert.ok(arm.hypotheses.count <= arm.hypotheses.maxTrials);
      assert.equal(arm.replay.rows.length, arm.hypotheses.count, `${s.id}/${armName}: every hypothesis must be replayed`);
      assert.equal(arm.replay.allReplayOk, true);
      assert.equal(arm.replay.allStrictValid, true);
      assert.equal(arm.replay.allAddSnapOk, true);
      assert.equal(arm.replay.allLockedRespected, true);
      assert.equal(arm.replay.allUntouchedPreserved, true);
      for (const row of arm.replay.rows) {
        assert.equal(row.noDuplicateAddedId, true);
        if (row.truthMatch) {
          assert.equal(row.samePhysicalMultiset, true);
          assert.equal(row.poseDiffCount, 0);
          assert.equal(row.interfaceErrorCount, 0);
        }
      }

      assert.equal(arm.ranking.uniquePresent, arm.ranking.decision === 'review-candidate');
      if (arm.ranking.uniquePresent) {
        assert.equal(arm.ranking.bestId, arm.ranking.ranked[0]?.id);
        const top = arm.ranking.ranked[0];
        assert.ok(top.support >= 2 && top.regress === 0 && top.netPixels > 0);
        assert.equal(truncationSignals(arm), false, `${s.id}/${armName}: unique recommendation is forbidden under any truncation signal`);
      } else if (arm.ranking.decision !== 'review-candidate') {
        assert.equal(arm.ranking.bestId, null);
      }
      if (arm.stats.truncation.global) {
        assert.equal(arm.ranking.bestId, null);
        assert.notEqual(arm.ranking.decision, 'review-candidate');
      }
      assert.equal(arm.stats.truncation.falseGlobalSuspect, false, `${s.id}/${armName}: global truncation must be backed by a real stage signal`);
      if (armName === 'default') {
        assert.equal(arm.camera, null);
        assert.equal(arm.colorEvidence, null);
        assert.equal(arm.stats.diagnostics, null);
        assert.equal(arm.inputs.extended, false);
      } else {
        assert.equal(arm.inputs.extended, true);
        assert.ok(arm.stats.diagnostics && arm.stats.diagnostics.enabled === true);
        assert.ok(arm.camera && arm.camera.ok === true);
        assert.equal(arm.camera.applied, 0);
        assert.equal(arm.camera.identityAccepted, false);
        assert.ok(arm.colorEvidence && arm.colorEvidence.ok === true);
        assert.equal(arm.colorEvidence.applied, 0);
        assert.equal(arm.colorEvidence.identityAccepted, false);
        assert.equal(arm.colorEvidence.truthSummary.misjudgments, 0, `${s.id}: no colour misjudgment`);
        const indep = arm.camera.independent;
        assert.equal(indep.borderMismatchCount, 0, `${s.id}: camera border claims must match fixture masks`);
        assert.ok(indep.overflowChecks.every((c) => c.signMatches === true), `${s.id}: candidate overflow claims must be confirmed`);
        assert.ok(indep.retakePairChecks.every((c) => c.verified === true), `${s.id}: retake pair claims must be independently verified`);
        assert.ok(indep.pairGridChecks.every((c) => c.verified === true), `${s.id}: indistinguishable/low-difference claims must be independently verified`);
        assert.equal(indep.retakePairsUnverified, 0);
        for (const t of arm.camera.retakes) {
          assert.ok(Math.abs(t.el) < 85, `${s.id}: retake must avoid poles`);
          assert.ok(Array.isArray(t.operations) && t.operations.length >= 1);
        }
        for (const check of arm.camera.independent.retakeChecks) {
          assert.equal(check.poleOk, true);
          assert.equal(check.knownDirectionOk, true, `${s.id}: new-direction retake must be >20° from known views`);
          assert.equal(check.pairSeparationOk, true, `${s.id}: retakes must be >20° apart`);
        }
      }
    }
  }

  const byIdMap = byId(report);

  /* ── colourAddPositive: clean high-confidence colour correction, unique truth preserved ── */
  {
    const s = byIdMap.get('colorAddPositive');
    const d = s.arms.default;
    const e = s.arms.extended;
    for (const arm of [d, e]) {
      assert.equal(arm.ranking.decision, 'review-candidate');
      assert.equal(arm.ranking.bestId, 'S01');
      assert.equal(arm.ranking.uniqueSuggestionMatchesTruth, true);
      assert.equal(arm.truth.truthFirstRank, 1);
      assert.equal(arm.stats.truncation.global, false);
      assert.equal(arm.stats.stageSummary.solver.evaluated, 24);
      assert.equal(arm.stats.stageSummary.solver.domain.source, 'explicit');
      assert.equal(arm.stats.stageSummary.solver.domain.exhaustive, true);
      assert.equal(arm.stats.stageSummary.solver.domain.count, 1);
    }
    assert.equal(s.compare.structureEquivalent, true);
    assert.equal(s.compare.hypothesisSetSame, true);
    assert.equal(s.compare.rankingDecisionSame, true);
    assert.equal(s.compare.rankingBestIdSame, true);
    assert.equal(s.compare.truthRecallSame, true);
    assert.equal(e.colorEvidence.truthSummary.corrections, 1);
    assert.equal(e.colorEvidence.truthSummary.abstentions, 0);
    assert.equal(e.colorEvidence.truthSummary.misjudgments, 0);
    assert.equal(e.colorEvidence.stats.truncated, false);
    const est = e.colorEvidence.estimates.find((row) => row.truth.truthId);
    assert.ok(est, 'truth colour estimate must exist');
    assert.equal(est.partId, 's1');
    assert.equal(est.originalColor, 1, 'candidate inherited colour 1');
    assert.equal(est.estimatedColor, 2, 'photos show truth colour 2');
    assert.equal(est.status, 'estimated');
    assert.equal(est.confidence, 'high');
    assert.equal(est.independentViews, 4);
    assert.deepEqual(est.reasons, []);
    assert.equal(est.views.length, 4);
    for (const v of est.views) assert.equal(v.resultColor, 2);
    assert.equal(est.truth.truthColor, 2);
    assert.equal(est.truth.classification, 'correction');
    // camera: framing-only corrections (no roll risk, no new-direction claim because ranking is unique)
    assert.equal(e.camera.stats.viewCounts.rollUndeclaredUnstable, 0);
    assert.equal(e.camera.stats.viewCounts.measuredLocked, 0);
    assert.ok(e.camera.retakes.length > 0);
    assert.ok(e.camera.retakes.every((t) => t.action === 'add-padding'));
    assert.ok(e.camera.retakes.every((t) => t.distinguishing === 'framing'));
  }

  /* ── colourConflictNegative: same structure, colour evidence abstains on view conflict ── */
  {
    const s = byIdMap.get('colorConflictNegative');
    const add = byIdMap.get('colorAddPositive');
    const e = s.arms.extended;
    assert.equal(e.ranking.decision, 'review-candidate');
    assert.equal(e.ranking.bestId, 'S01');
    assert.equal(e.ranking.uniqueSuggestionMatchesTruth, true);
    assert.equal(s.compare.structureEquivalent, true);
    // only the RGB of one view changed: structure must be identical to the positive scene
    assert.deepEqual(e.replay.rows, add.arms.extended.replay.rows, 'RGB-only change must not alter structure candidates');
    assert.deepEqual(e.ranking.ranked, add.arms.extended.ranking.ranked, 'RGB-only change must not alter ranking');
    assert.deepEqual(e.stats.stageSummary.solver, add.arms.extended.stats.stageSummary.solver, 'RGB-only change must not alter solver summary');
    assert.equal(e.colorEvidence.truthSummary.corrections, 0);
    assert.equal(e.colorEvidence.truthSummary.abstentions, 1);
    assert.equal(e.colorEvidence.truthSummary.misjudgments, 0);
    assert.equal(e.colorEvidence.truthSummary.truthReasonCounts['view-conflict'], 1);
    const est = e.colorEvidence.estimates.find((row) => row.truth.truthId);
    assert.ok(est);
    assert.equal(est.status, 'abstained');
    assert.equal(est.estimatedColor, null);
    assert.ok(est.reasons.includes('view-conflict'));
    assert.equal(est.truth.truthColor, 2);
    assert.equal(est.truth.classification, 'abstention');
    const results = est.views.map((v) => v.resultColor).filter((c) => c !== null);
    assert.ok(results.includes(2) && results.includes(4), 'conflicting views must be disclosed with their own colours');
  }

  /* ── outsideLegacyAutoRecall: extended auto domain recalls 3068b; auto domain stays auto ── */
  {
    const s = byIdMap.get('outsideLegacyAutoRecall');
    const d = s.arms.default;
    const e = s.arms.extended;
    for (const arm of [d, e]) {
      assert.equal(arm.inputs.partNumbers.provided, false);
      assert.equal(arm.inputs.partNumbers.disclosedScope, 'automatic-catalog-domain');
      assert.ok(!arm.args.includes('--part-numbers'));
      assert.equal(arm.stats.truncation.global, true);
      assert.equal(arm.ranking.bestId, null);
      assert.notEqual(arm.ranking.decision, 'review-candidate');
    }
    assert.equal(s.compare.autoDomainNotExplicit, true);
    assert.equal(s.compare.autoDomainBecameExplicit, false);
    assert.equal(d.stats.stageSummary.solver.domain.source, 'auto');
    assert.equal(d.stats.stageSummary.solver.domain.family, 'bricks-plates-bounded');
    assert.equal(d.stats.stageSummary.solver.domain.count, 24);
    assert.equal(d.stats.stageSummary.solver.domain.exhaustive, false);
    assert.ok(d.stats.stageSummary.solver.domain.omittedByScope > 0);
    assert.equal(e.stats.stageSummary.solver.domain.source, 'auto');
    assert.equal(e.stats.stageSummary.solver.domain.family, 'catalogue-evidence-selected');
    assert.equal(e.stats.stageSummary.solver.domain.count, 48);
    assert.equal(e.stats.stageSummary.solver.domain.exhaustive, false);
    assert.ok(e.stats.stageSummary.solver.domain.omittedByScope > 0);
    assert.equal(e.stats.stageSummary.solver.extended.enabled, true);
    assert.equal(e.stats.stageSummary.solver.extended.domainCount, 48);
    assert.equal(e.stats.stageSummary.solver.extended.domainExhaustive, false);
    assert.ok(e.stats.stageSummary.solver.extended.outsideLegacyFamily > 0);

    // legacy automatic domain cannot include the outside-24 tile 3068b
    assert.deepEqual(d.truth.truthCandidateIds, []);
    for (const row of d.replay.rows) assert.ok(row.added.every((a) => a.part !== '3068b'), 'legacy auto domain must not recall 3068b');
    // extended automatic domain recalls the hidden truth design without any part-number hint
    assert.equal(e.truth.truthCandidateIds.length, 1);
    assert.equal(e.truth.truthFirstRank, 4);
    const truthRow = e.replay.rows.find((r) => r.truthMatch);
    assert.ok(truthRow, 'extended auto domain must recall a truth-matching hypothesis');
    assert.equal(truthRow.samePhysicalMultiset, true);
    assert.equal(truthRow.poseDiffCount, 0);
    assert.equal(truthRow.interfaceErrorCount, 0);
    assert.equal(truthRow.added.length, 1);
    assert.equal(truthRow.added[0].part, '3068b');
    assert.deepEqual(truthRow.added[0].at, [5, 1, 0]);
    assert.deepEqual(truthRow.added[0].snap, { on: 'deck', stud: 20, receptor: 0 });
    assert.equal(truthRow.addedMapping[0].truthId, 't0');
    assert.equal(s.compare.truthRecall.extendedGainedTruth, true);
    assert.equal(s.compare.truthRecall.extendedLostTruth, false);
    assert.equal(e.stats.truncation.global, true);
    // colour evidence on flat synthetic photos must abstain, never invent a truth colour
    const est = e.colorEvidence.estimates.find((row) => row.truth.truthId);
    assert.ok(est);
    assert.equal(est.status, 'abstained');
    assert.equal(est.estimatedColor, null);
    assert.equal(est.truth.classification, 'abstention');
  }

  /* ── combinationAmbiguityRebuild: ambiguous combination, verified distinguishing retake, low-difference pair stays below threshold ── */
  {
    const s = byIdMap.get('combinationAmbiguityRebuild');
    const d = s.arms.default;
    const e = s.arms.extended;
    for (const arm of [d, e]) {
      assert.equal(arm.ranking.decision, 'ambiguous');
      assert.equal(arm.ranking.bestId, null);
      assert.equal(arm.stats.truncation.global, true);
      assert.equal(arm.stats.stageSummary.solver.evaluated, 32);
      assert.ok(arm.truth.truthCandidateIds.length >= 1, 'truth must be recalled by both arms at budget 32');
      assert.equal(arm.truth.truthFirstRank, 1);
    }
    assert.equal(s.compare.rankingDecisionSame, true);
    assert.equal(s.compare.rankingBestIdSame, true);
    assert.equal(s.compare.structureEquivalent, false, 'default and extended rebuild candidate sets differ and must be reported');
    assert.equal(s.compare.truthRecall.extendedGainedTruth, false);
    assert.equal(s.compare.truthRecall.extendedLostTruth, false);
    const truthRow = e.replay.rows.find((r) => r.truthMatch);
    assert.ok(truthRow);
    assert.equal(truthRow.samePhysicalMultiset, true);
    assert.equal(truthRow.poseDiffCount, 0);
    assert.equal(truthRow.interfaceErrorCount, 0);

    const retakeCounts = e.camera.stats.retakeCounts;
    assert.equal(retakeCounts.candidatePoolLimited, true);
    assert.equal(retakeCounts.candidatePoolSelected, 4);
    assert.ok(retakeCounts.focusPairCount >= 1);
    assert.equal(retakeCounts.lowDifferencePairs.length, 1);
    const lowPair = retakeCounts.lowDifferencePairs[0];
    assert.ok(lowPair.maxDiffPixels > 0 && lowPair.maxDiffPixels < 8, 'low-difference pair must stay below the 8px threshold');
    const gridCheck = e.camera.independent.pairGridChecks.find((c) => c.kind === 'low-difference');
    assert.ok(gridCheck && gridCheck.verified === true);
    assert.equal(gridCheck.reportedMaxDiffPixels, lowPair.maxDiffPixels);
    assert.equal(gridCheck.independentMaxDiffPixels, lowPair.maxDiffPixels, 'independent grid max diff must match the camera claim');
    assert.ok(gridCheck.gridEvaluated > 0 && gridCheck.gridEvaluated === gridCheck.gridTotal);
    assert.equal(gridCheck.gridClipped, 0);
    assert.equal(retakeCounts.indistinguishablePairs.length, 0);

    const viewRetakes = e.camera.retakes.filter((t) => t.kind === 'view' && t.action === 'shoot-new-direction');
    assert.ok(viewRetakes.length >= 1, 'ambiguous combination must receive a new-direction retake suggestion');
    for (const t of viewRetakes) {
      assert.equal(t.distinguishing, 'predicted-fine-geometry');
      assert.ok(t.precision === 'fine');
      assert.ok(t.discriminatingPixels >= 8);
      assert.ok(t.pairs.some((p) => p.focus === true && p.pixelDifference >= 8));
    }
    const pairChecks = e.camera.independent.retakePairChecks;
    assert.ok(pairChecks.length > 0);
    for (const row of pairChecks) {
      assert.equal(row.verified, true, `${row.retakeId} ${row.candidates.join('/')} must be independently verified`);
      assert.ok(row.independentDiffPixels >= 8);
    }
    assert.equal(e.camera.independent.retakePairsUnverified, 0);
    // colour evidence on flat synthetic photos must abstain for the truth candidate
    const est = e.colorEvidence.estimates.find((row) => row.truth.truthId);
    assert.ok(est);
    assert.equal(est.status, 'abstained');
    assert.equal(est.truth.classification, 'abstention');
  }

  /* ── rollRiskUndeclared: spurious adopted roll flagged; truth removal candidate is voted regressed but the risk is disclosed ── */
  {
    const s = byIdMap.get('rollRiskUndeclared');
    const d = s.arms.default;
    const e = s.arms.extended;
    assert.equal(s.compare.structureSame, true, 'remove-only scene must have identical structure between arms');
    assert.equal(s.compare.structureEquivalent, true);
    for (const arm of [d, e]) {
      assert.equal(arm.ranking.decision, 'keep');
      assert.equal(arm.ranking.bestId, null);
      assert.equal(arm.hypotheses.count, 1);
      assert.equal(arm.stats.truncation.global, false);
      assert.deepEqual(arm.truth.truthCandidateIds, ['S01']);
      assert.equal(arm.truth.truthFirstRank, 1);
    }
    const unstable = e.camera.views.find((v) => v.roll.mode === 'undeclared-unstable');
    assert.ok(unstable, 'undeclared roll instability must be diagnosed');
    assert.equal(unstable.roll.classification, 'undeclared-roll-unstable');
    assert.equal(unstable.roll.declaredLocked, false);
    assert.equal(unstable.roll.adoptedNonZeroRoll, true);
    assert.notEqual(unstable.roll.rollDeltaDeg, 0);
    assert.notEqual(unstable.roll.registeredRollDeg, unstable.roll.declaredRollDeg);
    assert.equal(unstable.robustness.checked, true);
    assert.equal(unstable.robustness.perturbationSensitive, true);
    assert.ok(String(unstable.robustness.verdict).includes('perturbation-sensitive'));
    assert.equal(e.camera.stats.viewCounts.rollUndeclaredUnstable, 1);
    const rollRetakes = e.camera.retakes.filter((t) => t.action === 'calibrate-roll');
    assert.equal(rollRetakes.length, 1);
    assert.equal(rollRetakes[0].kind, 'camera');
    assert.equal(rollRetakes[0].viewId, unstable.photoId);
    assert.equal(rollRetakes[0].az, unstable.declared.az);
    assert.equal(rollRetakes[0].el, unstable.declared.el);
    assert.ok(rollRetakes[0].operations.includes('calibrate-roll'));
    assert.equal(rollRetakes[0].distinguishing, 'camera-robustness');
    assert.ok(!e.camera.retakes.some((t) => t.action === 'add-padding'), 'no clipping signal in this scene');
    assert.equal(e.camera.stats.viewCounts.candidateOverflow, 0);
    assert.equal(e.camera.stats.viewCounts.photoEdgeTouched, 0);
    assert.equal(e.camera.independent.overflowChecks.length, 0);
    // the new-direction retake for S01 vs baseline is also independently verified
    const pairChecks = e.camera.independent.retakePairChecks;
    assert.ok(pairChecks.length >= 1);
    assert.ok(pairChecks.every((c) => c.verified === true));
    assert.equal(e.colorEvidence.estimates.length, 0, 'remove-only candidate has no added part to estimate');
  }

  /* ── rollDeclaredControl: truthfully declared roll 0 is measured-locked, no calibration suggestion, unique truth removal ── */
  {
    const s = byIdMap.get('rollDeclaredControl');
    const d = s.arms.default;
    const e = s.arms.extended;
    assert.equal(s.compare.structureSame, true);
    assert.equal(s.compare.structureEquivalent, true);
    for (const arm of [d, e]) {
      assert.equal(arm.ranking.decision, 'review-candidate');
      assert.equal(arm.ranking.bestId, 'S01');
      assert.equal(arm.ranking.uniqueSuggestionMatchesTruth, true);
      assert.equal(arm.truth.truthFirstRank, 1);
      assert.equal(arm.stats.truncation.global, false);
      assert.equal(arm.stats.stageSummary.solver.evaluated, 1);
      assert.equal(arm.stats.stageSummary.solver.domain.used, false);
    }
    assert.equal(e.camera.stats.viewCounts.measuredLocked, 4);
    assert.equal(e.camera.stats.viewCounts.rollUndeclaredUnstable, 0);
    assert.equal(e.camera.stats.viewCounts.candidateOverflow, 0);
    assert.equal(e.camera.stats.viewCounts.photoEdgeTouched, 0);
    assert.equal(e.camera.retakes.length, 0);
    for (const v of e.camera.views) {
      assert.equal(v.roll.mode, 'measured-locked');
      assert.equal(v.roll.classification, 'measured-pose');
      assert.equal(v.roll.declaredLocked, true);
      assert.equal(v.roll.rollDeltaDeg, 0);
      assert.equal(v.roll.adoptedNonZeroRoll, false);
    }
    assert.equal(e.camera.independent.overflowChecks.length, 0);
    assert.equal(e.camera.independent.retakePairChecks.length, 0);
    assert.equal(e.camera.independent.pairGridChecks.length, 0);
    assert.equal(e.colorEvidence.estimates.length, 0);
  }

  // ── quick suite must include real truncation and a truth-first-rank under truncation that is not a unique recommendation ──
  const truncatedRank1 = report.scenarios.filter((s) => s.arms.extended.truth.truthFirstRank === 1 && s.arms.extended.stats.truncation.global);
  assert.ok(truncatedRank1.length >= 1, 'quick must include a truth-first-rank scenario under real truncation');
  for (const s of truncatedRank1) {
    assert.equal(s.arms.extended.ranking.uniquePresent, false);
    assert.equal(s.arms.extended.ranking.bestId, null);
  }
});
