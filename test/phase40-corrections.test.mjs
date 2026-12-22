/**
 * Phase 40C — acceptance for the reproducible synthetic error-injection benchmark.
 *
 * The experiment itself lives in tools/bench-corrections.mjs.  This test drives the
 * SAME exported runner used by the CLI, so it checks the real observable metrics
 * (not a hand-written expectation of them): three protection-free positive recoveries,
 * correct-baseline false-positive controls, protection negative controls, and the
 * applied=0 / identityAccepted=false / digest-unchanged invariants on every scenario.
 *
 * No production code, fixture, lock or output is modified.  All generated data lives
 * in OS temporary directories and is removed after the run.  The report is explicitly
 * synthetic; no real-world gain is claimed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runExperiment, REPORT_FORMAT, FORMATS, buildFixture, injectionDisplacement } from '../tools/bench-corrections.mjs';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BENCH = path.join(ROOT, 'tools/bench-corrections.mjs');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};

// One shared experiment run for all assertions; the bench itself is deterministic.
const report = await runExperiment();
const byId = new Map(report.scenarios.map((s) => [s.id, s]));

function scenario(id) {
  const s = byId.get(id);
  assert.ok(s, `scenario ${id} must be present`);
  return s;
}

function assertIntegrity(s) {
  assert.equal(s.result.status, 0, `${s.id}: CLI must succeed`);
  assert.equal(s.metrics.ok, true, `${s.id}: report ok`);
  assert.deepEqual(s.metrics.errorCodes, [], `${s.id}: no errors`);
  assert.equal(s.metrics.format, FORMATS[s.mode], `${s.id}: format must match mode`);
  const i = s.integrity;
  assert.equal(i.applied, 0, `${s.id}: applied must stay 0`);
  assert.equal(i.identityAccepted, false, `${s.id}: identity must never be accepted`);
  assert.deepEqual(i.identityProblems, [], `${s.id}: nested identityAccepted must stay false`);
  assert.equal(i.denseProblem, null, `${s.id}: report must not expose binary buffers`);
  assert.equal(i.inputDigestUnchanged, true, `${s.id}: CLI must not write back to inputs`);
  assert.equal(i.modelDigestMatchesInput, true, `${s.id}: model digest must be echoed unchanged`);
  assert.equal(i.noTempAbsolutePathLeak, true, `${s.id}: report must not leak temp paths`);
}

test('bench report shape: synthetic label, machine-readable format, full scenario matrix', () => {
  assert.equal(report.format, REPORT_FORMAT);
  assert.equal(report.experiment, 'synthetic-error-injection');
  assert.equal(report.synthetic, true);
  assert.match(report.caveat, /合成实验/);
  assert.ok(report.method.fixtureSource.includes('createBuilder'));
  assert.ok(report.method.photoSource.includes('analytic'));
  assert.ok(Array.isArray(report.limitations) && report.limitations.length >= 2);
  assert.ok(report.limitations.some((s) => /真实/.test(s)));

  const ids = report.scenarios.map((s) => s.id);
  assert.equal(ids.length, 12);
  assert.equal(new Set(ids).size, ids.length);
  for (const mode of ['single', 'group', 'joint']) {
    assert.ok(ids.includes(`${mode}-unprotected`), `${mode} positive case`);
    assert.ok(ids.includes(`${mode}-correct-baseline`), `${mode} correct-baseline control`);
  }
  for (const id of ['joint-locked', 'joint-userfact', 'joint-mechanism', 'joint-field-frozen']) assert.ok(ids.includes(id));
  for (const s of report.scenarios) assertIntegrity(s);
});

test('fixtures are production-builder generated and geometrically legal (positive injection)', () => {
  for (const kind of ['single', 'group', 'joint']) {
    const truth = buildFixture(kind, 0);
    const wrong = buildFixture(kind, 1);
    for (const [label, model] of [['truth', truth], ['wrong', wrong]]) {
      const r = validate(model, catalog, STRICT_OPTS);
      assert.equal(r.ok, true, `${kind}/${label} strict validate: ${JSON.stringify(r.errors)}`);
      assert.deepEqual(r.errors, [], `${kind}/${label} errors`);
      assert.deepEqual(r.warnings, [], `${kind}/${label} warnings`);
    }
    assert.notDeepEqual(truth.parts.map((p) => p.at), wrong.parts.map((p) => p.at), `${kind}: injected offset must change geometry`);
    // The injected copy must still be a valid assembly, i.e. a geometrically legal misplacement.
  }
});

test('injected displacement vectors are measured from real copies, not a uniform "+z" claim', () => {
  const inj = report.method.injection;
  assert.equal(inj.scalarParameter, 'studShift');
  assert.match(inj.scalarSemantics, /夹具局部/);
  assert.match(inj.note, /single.*\[-1,0,\+1\]/);
  assert.equal(inj.zeroShiftMeansCorrectBaseline, true);
  assert.deepEqual(Object.keys(inj.observedVectors).sort(), ['group', 'joint', 'single']);

  // Positive: real displacement vectors are per fixture, derived from the copies used by the CLI.
  const expected = {
    single: { uniformAt: [-1, 0, 1], ids: ['target'] },
    group: { uniformAt: [0, 0, 1], ids: ['t1', 't2'] },
    joint: { uniformAt: [0, 0, 1], ids: ['legL', 'legR', 'span', 'tip'] },
  };
  for (const [kind, want] of Object.entries(expected)) {
    const truth = buildFixture(kind, 0);
    const wrong = buildFixture(kind, 1);
    const measured = injectionDisplacement(kind, truth, wrong);
    assert.deepEqual(measured.uniformAt, want.uniformAt, `${kind}: actual geometric delta`);
    assert.deepEqual(Object.keys(measured.vectors).sort(), want.ids);
    const s = scenario(`${kind}-unprotected`);
    assert.deepEqual(s.injectedDisplacement.uniformAt, want.uniformAt);
    assert.equal(s.injectedDisplacement.scalarStudShift, 1);
    for (const id of want.ids) {
      assert.deepEqual(s.injectedDisplacement.vectors[id].at, want.uniformAt);
      assert.deepEqual(s.injectedDisplacement.vectors[id].at, measured.vectors[id].at);
    }
  }
  // Negative: a zero scalar is a correct baseline, i.e. an exactly zero vector for every part.
  for (const kind of ['single', 'group', 'joint']) {
    const s = scenario(`${kind}-correct-baseline`);
    assert.equal(s.injectedDisplacement.scalarStudShift, 0);
    assert.deepEqual(s.injectedDisplacement.uniformAt, [0, 0, 0]);
    for (const v of Object.values(s.injectedDisplacement.vectors)) assert.deepEqual(v.at, [0, 0, 0]);
    const measured = injectionDisplacement(kind, buildFixture(kind, 0), buildFixture(kind, 0));
    assert.deepEqual(measured.uniformAt, [0, 0, 0]);
  }
});

test('decision classes: keep, tie evidence and protection blocking are counted and explained', () => {
  const single = scenario('single-unprotected');
  assert.deepEqual(single.metrics.decisionClasses, { keep: 0, recommended: 0, 'tie-abstention': 1, 'protection-blocked': 0, other: 0 });
  assert.equal(single.metrics.abstentions, 1, 'unrecommended tie evidence counts as abstention');
  assert.ok(single.metrics.abstentionReasons.length > 0, 'tie abstention must give a readable reason');
  assert.equal(single.metrics.protectionBlockReasons.length, 0);
  assert.deepEqual(single.metrics.decisionClassStatuses['tie-abstention'], ['ambiguous']);

  for (const mode of ['single', 'group', 'joint']) {
    const keepRow = scenario(`${mode}-correct-baseline`).metrics;
    assert.deepEqual(keepRow.decisionClasses, { keep: 1, recommended: 0, 'tie-abstention': 0, 'protection-blocked': 0, other: 0 });
    assert.equal(keepRow.abstentions, 0, 'keep is not an abstention');
  }
  for (const mode of ['group', 'joint']) {
    const m = scenario(`${mode}-unprotected`).metrics;
    assert.deepEqual(m.decisionClasses, { keep: 0, recommended: 1, 'tie-abstention': 0, 'protection-blocked': 0, other: 0 });
    assert.equal(m.abstentions, 0, 'recommendation is not an abstention');
  }

  // Protection blocks must be counted as abstentions per the metric doc, with readable reasons.
  for (const id of ['single-locked', 'group-locked', 'joint-locked', 'joint-userfact', 'joint-mechanism', 'joint-field-frozen']) {
    const m = scenario(id).metrics;
    assert.equal(m.decisionClasses['protection-blocked'], 1, `${id}: protection block classified`);
    assert.equal(m.abstentions, 1, `${id}: protection block counted in abstentions`);
    assert.ok(m.protectionBlockReasons.length > 0, `${id}: readable protection reason`);
    assert.equal(m.abstentionReasons.length, 0, `${id}: not a tie abstention`);
    assert.equal((m.decisionStatus.locked || 0) + (m.decisionStatus.insufficient || 0), 1);
  }
  const cls = scenario('joint-field-frozen').metrics.decisionClassStatuses['protection-blocked'];
  assert.deepEqual(cls, ['insufficient']);
});

test('positive cases: all three modes recover injected pose + connection from actual output', () => {
  for (const mode of ['single', 'group', 'joint']) {
    const s = scenario(`${mode}-unprotected`);
    assert.equal(s.injectedKnownOffsetStuds, 1);
    assert.equal(s.protection, 'none');
    assert.ok(s.metrics.registeredViews >= 2, `${mode}: independent registered views`);
    assert.ok(s.metrics.evaluated > 0, `${mode}: real budget spent`);
    assert.ok(s.metrics.feasible > 0, `${mode}: at least one feasible trial`);
    assert.ok(s.metrics.improved > 0, `${mode}: at least one improved comparison`);
    assert.equal(s.recovery.exactPositionAndConnectionRecovered, true, `${mode}: exact recovery`);
    assert.equal(s.recovery.connectionRecovered, true, `${mode}: connection endpoint recovered`);
    assert.ok(['review-candidate', 'competing-evidence', 'feasible-improved-evidence'].includes(s.recovery.source), `${mode}: recovery source must be observed output`);
    assert.ok(s.recovery.trialId, `${mode}: recovery must name a concrete trial`);
    // Recovery is checked from the emitted trial changes, never from a fixture-side short circuit.
    assert.ok(s.recovery.feasibleImprovedCount > 0);
  }
  const single = scenario('single-unprotected');
  const group = scenario('group-unprotected');
  const joint = scenario('joint-unprotected');
  assert.equal(single.recovery.source, 'competing-evidence');
  assert.equal(single.metrics.decisionStatus.ambiguous, 1, 'single mode must honestly abstain on tied evidence');
  assert.equal(single.metrics.reviewCandidates, 0);
  assert.ok(single.metrics.abstentionReasons.some((r) => /弃权|无法唯一/.test(r)));
  assert.equal(group.recovery.source, 'review-candidate');
  assert.equal(group.metrics.reviewCandidates, 1);
  assert.equal(joint.recovery.source, 'review-candidate');
  assert.equal(joint.metrics.reviewCandidates, 1);
});

test('correct-baseline negative controls: no false-positive candidate or improvement', () => {
  for (const mode of ['single', 'group', 'joint']) {
    const s = scenario(`${mode}-correct-baseline`);
    assert.equal(s.injectedKnownOffsetStuds, 0);
    assert.equal(s.recovery.exactPositionAndConnectionRecovered, false);
    assert.equal(s.metrics.reviewCandidates, 0, `${mode}: no review candidate on a correct baseline`);
    assert.equal(s.metrics.improved, 0, `${mode}: no improved comparison on a correct baseline`);
    assert.equal(s.metrics.blockers.length, 0, `${mode}: no protection blockers on an unprotected correct baseline`);
  }
});

test('protection negative controls: locks, mechanism and frozen fields stop trials with reasons', () => {
  const unprotected = scenario('joint-unprotected');
  const cases = [
    { id: 'joint-locked', codes: ['lock-explicit'] },
    { id: 'joint-userfact', codes: ['lock-explicit', 'lock-facts'] },
    { id: 'joint-mechanism', codes: ['mechanism', 'mechanism-intersection'] },
  ];
  for (const c of cases) {
    const s = scenario(c.id);
    assert.equal(s.metrics.evaluated, 0, `${c.id}: no physical trial`);
    assert.equal(s.metrics.feasible, 0, `${c.id}: no feasible trial`);
    assert.equal(s.metrics.reviewCandidates, 0, `${c.id}: no recommendation`);
    assert.equal(s.recovery.exactPositionAndConnectionRecovered, false, `${c.id}: no recovery claim`);
    const codes = s.metrics.blockers.map((b) => b.code);
    for (const want of c.codes) assert.ok(codes.includes(want), `${c.id}: expected blocker ${want}, got ${JSON.stringify(codes)}`);
    assert.ok(codes.length > 0, `${c.id}: structured blocker required`);
  }
  const field = scenario('joint-field-frozen');
  assert.equal(field.metrics.evaluated, 0);
  assert.equal(field.metrics.reviewCandidates, 0);
  assert.ok(field.metrics.warningCodes.includes('field-all-candidates-blocked'), 'field freeze must report full blocking');
  assert.ok(field.metrics.fieldChecks, 'field freeze must report fieldAudit checks');
  assert.ok(field.metrics.fieldChecks.blocked > 0, 'field freeze must actually block examined candidates');

  // Paired quantification: protection removes the trials/candidates the unprotected case used.
  for (const c of ['joint-locked', 'joint-userfact', 'joint-mechanism', 'joint-field-frozen']) {
    const p = report.protectionImpact.find((x) => x.protectedScenario === c);
    assert.ok(p, `protection impact row for ${c}`);
    assert.equal(p.baselineEvaluated, unprotected.metrics.evaluated);
    assert.equal(p.protectedEvaluated, 0);
    assert.equal(p.evaluatedDelta, -unprotected.metrics.evaluated);
    assert.equal(p.protectedReviewCandidates, 0);
    assert.equal(p.reviewCandidateDelta, -unprotected.metrics.reviewCandidates);
  }
});

test('single/group explicit locks also abstain from trial and recommendation', () => {
  for (const mode of ['single', 'group']) {
    const s = scenario(`${mode}-locked`);
    assert.equal(s.metrics.evaluated, 0, `${mode}: explicit lock stops trials`);
    assert.equal(s.metrics.reviewCandidates, 0, `${mode}: explicit lock stops candidate`);
    assert.equal(s.metrics.decisionStatus.locked >= 1, true, `${mode}: locked decision recorded`);
    if (mode === 'single') assert.ok(s.metrics.lockedTargets.includes('target'));
    if (mode === 'group') assert.ok(s.metrics.lockedGroups.includes('module:tower'));
  }
});

test('CLI emits the same machine-readable synthetic report on stdout', () => {
  const res = spawnSync(process.execPath, [BENCH], {
    cwd: ROOT, encoding: 'utf8', timeout: 300000, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr.slice(0, 1000));
  const json = JSON.parse(res.stdout);
  assert.equal(json.format, REPORT_FORMAT);
  assert.equal(json.synthetic, true);
  assert.equal(json.scenarios.length, 12);
  assert.equal(new Set(json.scenarios.map((s) => s.id)).size, 12);
  // Deterministic core: identical machine-readable summary across direct-run and CLI-run.
  assert.deepEqual(json.byMode, report.byMode);
  assert.deepEqual(json.protectionImpact, report.protectionImpact);
  const serialized = JSON.stringify(json);
  assert.ok(!serialized.includes('/tmp/') && !serialized.includes('\\Temp\\'), 'report must not embed temp paths');
});
