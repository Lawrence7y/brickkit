// Phase 56A：全局装配求解器改进 —— opt-in `complete` 证据策略。
//
// 目标（docs/phase54-global-assembly-abstention.md 的五个 quick 场景）：
//   · 定位全部截断弃权原因（栅格预算在生成顺序上打满 + tier 忽略符号 + 无去重）；
//   · 对证据充分的场景给出唯一 review-candidate（translationBom、ambiguousAbstain）；
//   · 真正歧义/无证据的场景仍然弃权（wrongConnection、technicLegal、noChange）；
//   · 默认协议逐字节不变（旧调用方零影响），opt-in 通过显式 `evidencePolicy:'complete'`
//     或 `--evidence-policy complete` 开启；
//   · 不放宽栅格预算（仍 96）、不上调阈值、不硬编码场景名；不写业务真值、不自动应用。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import {
  EVIDENCE_POLICIES,
  GLOBAL_POSITION_CANDIDATES_FORMAT,
  GLOBAL_POSITION_LIMITS,
  enumerateGlobalPositionCandidates,
} from '../src/core/repair/global-position-candidates.js';
import {
  GLOBAL_ASSEMBLY_FORMAT,
  GLOBAL_ASSEMBLY_THRESHOLDS,
  solveGlobalAssembly,
} from '../src/core/repair/solve-global-assembly.js';
import {
  SUITES,
  buildFixtureModels,
  runBenchmark,
} from '../tools/bench-global-assembly.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BENCH_CLI = path.join(ROOT, 'tools/bench-global-assembly.mjs');
const QUICK = Object.freeze(['ambiguousAbstain', 'noChange', 'technicLegal', 'translationBom', 'wrongConnection']);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = Object.freeze({
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
});
const clone = (v) => JSON.parse(JSON.stringify(v));

/* ───────────────────────── fixtures (real builder, strict-valid) ───────────────────────── */

/** 4x4 plate + one 1x2 brick: the brick can slide or re-clutch over 32 real snap poses. */
function deckBrickModel() {
  const b = createBuilder({ catalog, meta: { name: 'p56-deck-brick', front: '+z' } });
  b.add('3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 14, { id: 'brick', on: 'deck', stud: 0, step: 2 });
  return b.model();
}

/* ───────────────────────── unit tests (A: complete policy) ───────────────────────── */

test('P56A: EVIDENCE_POLICIES exposes default + complete and the default stays at the Phase 51 limit', () => {
  assert.deepEqual([...EVIDENCE_POLICIES], ['default', 'complete']);
  assert.equal(GLOBAL_POSITION_LIMITS.maxPhotoRasters, 96, 'raster cap is NOT relaxed');
});

test('P56A: A policy option fail-closed on unknown values', () => {
  const model = deckBrickModel();
  const out = enumerateGlobalPositionCandidates(model, catalog, undefined, { evidencePolicy: 'aggressive' });
  assert.equal(out.ok, false);
  assert.ok(out.errors.some((e) => e.code === 'invalid-evidence-policy'));
  assert.equal(out.hypotheses.length, 0);
});

test('P56A: complete policy — same shell contract, no TypedArrays, deterministic, no unique pick from A', () => {
  const model = deckBrickModel();
  const a = enumerateGlobalPositionCandidates(model, catalog, undefined, { evidencePolicy: 'default' });
  const b = enumerateGlobalPositionCandidates(model, catalog, undefined, { evidencePolicy: 'complete' });
  for (const r of [a, b]) {
    assert.equal(r.format, GLOBAL_POSITION_CANDIDATES_FORMAT);
    assert.equal(r.bestId, null, 'A never picks a unique choice');
    assert.equal(r.identityAccepted, false);
    assert.equal(r.applied, 0);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.ok(Array.isArray(r.hypotheses));
    const text = JSON.stringify(r);
    assert.ok(!text.includes('catalog/parts'), 'no path leak');
    // typed arrays cannot occur in the JSON-visible residual record
    for (const h of r.hypotheses) {
      const v = h.positionEvidence.views;
      assert.ok(Array.isArray(v.groups));
      assert.equal(typeof v.byGroup, 'object');
      for (const row of Object.values(v.byGroup)) {
        assert.equal(typeof row.strength, 'number');
        assert.equal(typeof row.gainPixels, 'number');
      }
    }
  }
  // deterministic: identical inputs produce identical output
  const b2 = enumerateGlobalPositionCandidates(model, catalog, undefined, { evidencePolicy: 'complete' });
  assert.deepEqual(b2, b);
});

test('P56A: complete policy resolves box-identical classes analytically (derived from the baseline raster, never a fabricated zero row) and never inflates support', () => {
  const model = deckBrickModel();
  const r = enumerateGlobalPositionCandidates(model, catalog, undefined, { evidencePolicy: 'complete' });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.ok(r.hypotheses.length > 0);
  // no registered contexts: every emitted hypothesis carries a residual record
  // (no measurement was possible, so nothing is capped and nothing is fabricated)
  for (const h of r.hypotheses) {
    const v = h.positionEvidence.views;
    assert.equal(v.used, false, 'no contexts → nothing measured');
    assert.equal(v.rasters, 0);
    assert.equal(v.capped, false, 'no views is an absence of evidence, not truncation');
    assert.equal(v.evidenceMethod, 'none', 'nothing was measured: say so instead of pretending');
    assert.equal(h.positionEvidence.tier, 'none');
    assert.equal(h.positionEvidence.views.strength, 0);
  }
  assert.equal(r.stats.views.rasters, 0);
  assert.equal(r.stats.views.truncated, false);
});

test('P56A: complete policy keeps the report bounded and clean when no contexts exist', () => {
  const model = buildFixtureModels('translationBom').baseline;
  const out = solveGlobalAssembly(model, catalog, undefined, { evidencePolicy: 'complete', maxTrials: 4 });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.identityAccepted, false);
  assert.equal(out.applied, 0);
  // With no contexts, the decision must be insufficient (no photo evidence)
  assert.equal(out.decision, 'insufficient');
  assert.equal(out.bestId, null);
  assert.ok(out.stats.decisionReasons.includes('no-photo-evidence'));
  assert.ok(!out.stats.decisionReasons.includes('evidence-coverage-truncated'),
    'no contexts is an absence of evidence, not raster truncation');
  assert.ok(Array.isArray(out.hypotheses));
});

test('P56A: complete policy never exceeds maxPhotoRasters and discloses truncation if the cap bites', () => {
  const b = createBuilder({ catalog, meta: { name: 'p56-wide', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  // e.g. four 1x2 bricks on studs 0, 8, 16, 24 (each occupies two stud cells)
  for (let i = 0; i < 4; i += 1) b.add('3004', 14, { id: `b${i}`, on: 'deck', stud: i * 8, step: 2 });
  const model = b.model();
  assert.equal(validate(clone(model), catalog, STRICT_OPTS).ok, true);
  const r = enumerateGlobalPositionCandidates(model, catalog, undefined, { evidencePolicy: 'complete' });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.ok(r.stats.views.rasters <= GLOBAL_POSITION_LIMITS.maxPhotoRasters);
  if (r.stats.views.truncated === true) {
    assert.ok(r.stats.reasons.includes('photo-raster-budget-exhausted'));
    assert.ok(r.truncated === true);
  }
});

/* ───────────────────────── unit tests (C: policy relay) ───────────────────────── */

test('P56A: C relays evidencePolicy to A and fail-closes on unknown values', () => {
  const model = deckBrickModel();
  const bad = solveGlobalAssembly(model, catalog, undefined, { evidencePolicy: 'nope' });
  assert.equal(bad.ok, false);
  assert.equal(bad.decision, 'insufficient');
  assert.ok(bad.errors.some((e) => e.code === 'invalid-evidence-policy'));
  assert.equal(bad.identityAccepted, false);
  assert.equal(bad.applied, 0);

  const out = solveGlobalAssembly(model, catalog, undefined, { evidencePolicy: 'complete', maxTrials: 4 });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.format, GLOBAL_ASSEMBLY_FORMAT);
  assert.equal(out.stats.budgets.evidencePolicy, 'complete');
  assert.equal(out.identityAccepted, false);
  assert.equal(out.applied, 0);
  assert.equal(out.bestId, null, 'no photo evidence → no unique claim');
  assert.equal(out.decision, 'insufficient');

  const def = solveGlobalAssembly(model, catalog, undefined, { maxTrials: 4 });
  assert.equal(def.stats.budgets.evidencePolicy, 'default');
  // the default request must not even mention the policy to A (byte-identical protocol)
  assert.equal(JSON.stringify(def).includes('"evidencePolicy":"complete"'), false);
});

test('P56A: C default path stays exactly at Phase 51 thresholds (no threshold relaxed)', () => {
  assert.equal(GLOBAL_ASSEMBLY_THRESHOLDS.minSupportViews, 2);
  assert.equal(GLOBAL_ASSEMBLY_THRESHOLDS.totalMarginMin, 0.05);
  assert.equal(GLOBAL_ASSEMBLY_THRESHOLDS.positionMarginMin, 0.02);
  assert.equal(GLOBAL_ASSEMBLY_THRESHOLDS.wPosition, 0.75);
  assert.equal(GLOBAL_ASSEMBLY_THRESHOLDS.wConnection, 0.25);
  assert.equal(GLOBAL_ASSEMBLY_THRESHOLDS.tierBase.supported, 0.85);
});

/* ───────────────────────── end-to-end bench (opt-in) ───────────────────────── */

let cachedDefault = null;
let cachedComplete = null;
const defaultReport = async () => {
  if (!cachedDefault) cachedDefault = await runBenchmark({ suite: 'quick' });
  return cachedDefault;
};
const completeReport = async () => {
  if (!cachedComplete) cachedComplete = await runBenchmark({ suite: 'quick', evidencePolicy: 'complete' });
  return cachedComplete;
};

test('P56A: bench default suite output is unchanged by the opt-in (Phase 54 lock still holds)', async () => {
  const report = await defaultReport();
  assert.equal(report.suite, 'quick');
  assert.equal(report.experiment.evidencePolicy, 'default');
  assert.equal(report.summary.abstentionCases, QUICK.length, 'default policy still abstains on all five');
  assert.equal(report.summary.failedCases, 0, JSON.stringify(report.failures));
  for (const s of report.scenarios) {
    assert.equal(s.decision, 'ambiguous', `${s.id} default decision unchanged`);
    assert.equal(s.abstention.bestId, null);
    assert.equal(s.abstention.truncated, true);
  }
  const text = JSON.stringify(report);
  for (const claim of ['review-candidate', 'blind-test-passed', 'formal-accepted', 'release-ready']) {
    assert.equal(text.includes(claim), false, `default report must not contain ${claim}`);
  }
});

test('P56A: complete policy turns the evidence-backed controls into unique correct recommendations', async () => {
  const base = await defaultReport();
  const report = await completeReport();
  assert.equal(report.experiment.evidencePolicy, 'complete');
  assert.equal(report.summary.failedCases, 0, JSON.stringify(report.failures));
  assert.equal(report.summary.totalCases, QUICK.length);
  const byId = new Map(report.scenarios.map((s) => [s.id, s]));
  const before = new Map(base.scenarios.map((s) => [s.id, s]));

  // translationBom: the 1x2 brick one stud back is the unique, correct repair
  const tb = byId.get('translationBom');
  assert.equal(tb.decision, 'review-candidate', JSON.stringify(tb.abstention));
  assert.ok(typeof tb.abstention.bestId === 'string' && tb.abstention.bestId.length > 0);
  assert.equal(tb.abstention.truncated, false);
  assert.equal(tb.abstention.expectedAbstention, false);
  assert.ok(tb.scores.diagnostics.matchedPositions > before.get('translationBom').scores.diagnostics.matchedPositions,
    'the recommendation must actually improve the proposed position match');
  assert.equal(tb.safety.identityAccepted, false);
  assert.equal(tb.safety.applied, 0);
  assert.deepEqual(tb.safety.pathLeaks, []);
  assert.equal(tb.safety.unchangedOnDisk, true);

  // ambiguousAbstain: the 4x4 plate has one uniquely dominant stud pose under the
  // fixed cameras; complete evidence identifies it and the truth is recovered
  const aa = byId.get('ambiguousAbstain');
  assert.equal(aa.decision, 'review-candidate', JSON.stringify(aa.abstention));
  assert.equal(aa.abstention.truncated, false);
  assert.ok(aa.scores.diagnostics.matchedPositions > before.get('ambiguousAbstain').scores.diagnostics.matchedPositions);

  // the three genuinely undecidable controls still abstain — no fabricated winner
  for (const id of ['noChange', 'technicLegal', 'wrongConnection']) {
    const s = byId.get(id);
    assert.equal(s.decision, 'ambiguous', `${id} must remain an honest abstention`);
    assert.equal(s.abstention.abstained, true, `${id} abstained`);
    assert.equal(s.abstention.bestId, null, `${id} no bestId`);
    assert.equal(s.abstention.truncated, false, `${id} complete coverage must not need truncation`);
  }
  // noChange: no change is needed; the correct answer is to keep the baseline
  assert.ok(byId.get('noChange').scores.diagnostics.matchedPositions === byId.get('noChange').scores.diagnostics.truthCount);

  // every scenario: safe read-only envelope, bounded hypotheses, no path leaks
  for (const s of report.scenarios) {
    assert.equal(s.status, 'ran');
    assert.equal(s.safety.identityAccepted, false);
    assert.equal(s.safety.applied, 0);
    assert.deepEqual(s.safety.pathLeaks, []);
    assert.equal(s.safety.unchangedOnDisk, true);
    assert.ok(Number.isInteger(s.cli.hypothesesCount) && s.cli.hypothesesCount <= 64);
    assert.equal(s.cli.truncated, false, `${s.id} complete coverage should not truncate`);
  }
  assert.ok(report.summary.meanProposedPositionAccuracy >= base.summary.meanProposedPositionAccuracy,
    'complete evidence must not lower the proposed position accuracy');
  assert.ok(report.summary.abstentionCases < base.summary.abstentionCases,
    'at least one control must become decidable');
});

test('P56A: complete policy cannot satisfy any formal release gate (still synthetic, read-only)', async () => {
  const report = await completeReport();
  const { inspectFormalEvidence } = await import('../tools/formal-release-check.mjs');
  const r = inspectFormalEvidence({ benchReport: report });
  assert.equal(r.gates['bench-passed'].status, 'failed');
  assert.notEqual(r.verdict, 'release-ready');
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
  assert.equal(report.synthetic, true);
  assert.match(String(report.disclaimer), /SYNTHETIC/);
  // only the two evidence-backed controls carry a review-candidate; the report
  // never claims a formal pass
  const text = JSON.stringify(report);
  for (const claim of ['blind-test-passed', 'formal-accepted', 'release-ready']) {
    assert.equal(text.includes(claim), false, `report must not contain ${claim}`);
  }
});

/* ───────────────────────── declared-expectation accounting (Phase 56A) ───────────────────────── */

test('P56A: 声明预期显式计账：failedCases=0 不能代替“预期满足”，ambiguousAbstain 计入预期偏差', async () => {
  const report = await completeReport();
  const base = await defaultReport();
  assert.equal(report.summary.failedCases, 0, JSON.stringify(report.failures));

  // The fixture declares `ambiguousAbstain` as an abstention control; under the
  // opt-in complete policy it resolves to a unique recommendation. That is a
  // DECLARED-EXPECTATION DEVIATION and must be counted as such — never hidden
  // behind a zero `failedCases`.
  const aa = report.scenarios.find((s) => s.id === 'ambiguousAbstain');
  assert.equal(aa.expectedAbstention, true, 'the Phase 51E fixture declaration is unchanged');
  assert.equal(aa.expectation.expected, 'abstain');
  assert.equal(aa.expectation.observed, 'recommend');
  assert.equal(aa.expectation.met, false, 'the declared expectation was NOT met');
  assert.equal(aa.expectation.explainedBy, 'complete-evidence-policy-resolved-the-declared-abstention');
  assert.equal(aa.decision, 'review-candidate');

  assert.equal(report.summary.expectation.declared, QUICK.length);
  assert.equal(report.summary.expectation.satisfied, false,
    'a declared expectation was not met — the summary must not claim satisfaction');
  assert.ok(report.summary.expectation.deviationCases.includes('ambiguousAbstain'));
  assert.deepEqual(report.summary.expectation.unexplainedDeviationCases, [],
    'every deviation must carry a machine-checked cause');
  const metCases = report.scenarios.filter((s) => s.expectation.met === true).map((s) => s.id);
  assert.ok(metCases.includes('translationBom'), 'the evidence-backed repair is still met');

  // Under the default protocol the same five scenarios all abstain, so the
  // four repair expectations are NOT met either — again counted, not hidden.
  assert.equal(base.summary.failedCases, 0);
  assert.equal(base.summary.expectation.satisfied, false);
  assert.ok(base.summary.expectation.deviationCases.includes('translationBom'));
  assert.deepEqual(base.summary.expectation.unexplainedDeviationCases, []);
  const defaultAa = base.scenarios.find((s) => s.id === 'ambiguousAbstain');
  assert.equal(defaultAa.expectation.met, true, 'the default protocol still abstains on the control');
});

test('P56A: 基准报告逐场景披露决策理由与视角证据（平局/截断可机器核对）', async () => {
  const report = await completeReport();
  for (const s of report.scenarios) {
    assert.ok(Array.isArray(s.abstention.decisionReasons), `${s.id}: decision reasons must be disclosed`);
    assert.ok(s.abstention.evidence && typeof s.abstention.evidence === 'object');
    assert.ok(s.abstention.evidence.registeredViews >= 2, `${s.id}: real multi-view evidence`);
    assert.ok(s.abstention.evidence.independentGroups >= 2, `${s.id}: independent view groups`);
  }
  assert.ok(SUITES.full.includes('symmetricTie'), 'the genuine-tie control belongs to the full suite');
  assert.ok(SUITES.quick.includes('ambiguousAbstain'), 'the existing quick suite is unchanged');
});

/* ───────────────────────── CLI integration (opt-in flag) ───────────────────────── */

test('P56A: bench CLI accepts --evidence-policy complete and rejects invalid values with exit 2', () => {
  const ok = spawnSync(process.execPath, [BENCH_CLI, '--suite', 'quick', '--max-trials', '16', '--evidence-policy', 'complete'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
  });
  assert.equal(ok.status, 0, ok.stderr);
  const json = JSON.parse((ok.stdout || '').trim());
  assert.equal(json.suite, 'quick');
  assert.equal(json.experiment.evidencePolicy, 'complete');
  assert.equal(json.summary.failedCases, 0, JSON.stringify(json.failures));
  assert.ok(json.scenarios.every((s) => s.cli.flagsPassed.includes('--evidence-policy')));

  const bad = spawnSync(process.execPath, [BENCH_CLI, '--suite', 'quick', '--evidence-policy', 'bogus'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
  assert.equal(bad.status, 2);
});
