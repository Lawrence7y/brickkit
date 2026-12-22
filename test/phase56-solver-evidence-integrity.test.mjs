// Phase 56A（复核版）——证据完整性三件事的真实断言：
//
//   1) 解析跳过的“同盒候选”残差行必须是从已校验基准 owner 栅格**推导**出来的，
//      不是编造的“全 0 实测值”；解析行与实测行逐视角相等（对照核实），
//      并且解析行永远不产生支持票（不得误计支持）。
//   2) 测量失败 / 部分证据（组内缺视角、预算截断）必须显式标记 incomplete，
//      并阻止唯一推荐；实测用**真实多视角**与真实预算截断验证，
//      而不是“没有视角所以什么都没发生”。
//   3) C 侧对不完整证据 fail-closed：即使领先候选分数明确也不给唯一建议。
//
// 本文件只驱动生产模块（真实夹具 + 真实登记视角 + 真实栅格预算），
// 不改夹具、不放宽阈值、不硬编码场景名。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts } from '../src/core/core.js';
import { loadFreshCorrectionContext } from '../src/core/repair/suggest-corrections.js';
import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  createIssueSink,
  prepareContexts,
  resolveCatalogPartsMap,
} from '../src/core/repair/correction-evidence.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { getDef } from '../src/core/repair/group-geometry.js';
import { enumerateGlobalPositionCandidates } from '../src/core/repair/global-position-candidates.js';
import { solveGlobalAssembly } from '../src/core/repair/solve-global-assembly.js';
import { buildScenarioFixture, writeFixture } from '../tools/bench-global-assembly.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'), '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = Object.freeze({
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
});
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));

/** Exact (unrounded) world box signature — the premise of the analytic row. */
const exactBoxes = (part) => JSON.stringify(
  partBoxes(part, getDef(catalog, part.part))
    .map((b) => [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4] || a[5] - b[5])
);

/**
 * The residual row a box-identical candidate MUST have, derived independently
 * from the validated baseline owner raster (same ownership ⇒ same owned
 * pixels; owned pixels are inside the baseline mask ⇒ never "missing", only
 * possibly "surplus").
 */
function expectedAnalyticRow(prepared, partId) {
  const idx = prepared.baseIds.indexOf(partId);
  if (idx < 0) return null;
  const n = prepared.w * prepared.h;
  let mine = 0;
  let sourceMissing = 0;
  let sourceSurplus = 0;
  let gainPixels = 0;
  for (let p = 0; p < n; p += 1) {
    const pm = prepared.photoMask[p] === 1;
    const bm = prepared.baseMask[p] === 1;
    if (!bm || prepared.baseOwners[p] !== idx) continue;
    mine += 1;
    if (pm && !bm) { sourceMissing += 1; gainPixels += 1; }
    if (!pm) { sourceSurplus += 1; gainPixels -= 1; }
  }
  return { mine, sourceMissing, sourceSurplus, gainPixels, strength: n > 0 ? gainPixels / n : 0 };
}

/** Prepare the registered contexts exactly like production A does. */
function prepare(model, contexts) {
  const map = resolveCatalogPartsMap(catalog);
  const sink = createIssueSink();
  const prep = prepareContexts(model, catalog, map, contexts, CORRECTION_EVIDENCE_THRESHOLDS, sink);
  return prep.prepared.filter((c) => c.usable === true && c.baselineFrame && c.baseMask && c.baseOwners && c.warpStep);
}

async function withFixture(scenarioId, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `p56a-${scenarioId}-`));
  try {
    const fixture = await buildScenarioFixture(scenarioId, dir);
    return await fn(fixture, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function loadContexts(model, photos, photosDir, modelFile) {
  const sink = { errors: [], warnings: [], seen: new Set(), stats: { repeatedIssues: 0, stages: {}, skipped: {} }, views: [] };
  const fresh = await loadFreshCorrectionContext(model, photos, catalog, {
    dir: photosDir,
    modelSha256: sha256Hex(fs.readFileSync(modelFile)),
  }, sink);
  return Array.isArray(fresh?.contexts) ? fresh.contexts : [];
}

/* ───────────────────────── 1. analytic row: derived, not fabricated ───────────────────────── */

test('P56A-R: 解析跳过的同盒候选残差行与独立推导逐视角相等（对照核实），且不再编造全 0', async () => {
  let analyticRows = 0;
  let nonZeroRows = 0;
  for (const scenarioId of ['translationBom', 'symmetricTie']) {
    await withFixture(scenarioId, async (fixture) => {
      const prepared = prepare(fixture.model, fixture.contexts);
      assert.ok(prepared.length >= 2, `${scenarioId}: real multi-view contexts required`);
      const a = enumerateGlobalPositionCandidates(fixture.model, catalog, fixture.contexts, { evidencePolicy: 'complete' });
      assert.equal(a.ok, true, JSON.stringify(a.errors));
      const baselineById = new Map(fixture.model.parts.map((p) => [p.id, p]));
      const groupsOf = (prepared) => {
        const map = new Map();
        for (const c of prepared) {
          const g = String(c.independenceGroup ?? 'none');
          if (!map.has(g)) map.set(g, []);
          map.get(g).push(c);
        }
        return map;
      };
      const groupMap = groupsOf(prepared);
      let checked = 0;
      for (const h of a.hypotheses) {
        const change = h.changes[0];
        const before = baselineById.get(change.partId);
        if (!before) continue;
        if (exactBoxes(change.after) !== exactBoxes(before)) continue;   // not a box-identical class
        const views = h.positionEvidence.views;
        assert.equal(views.evidenceMethod, 'analytic-owner-equivalence',
          `${scenarioId}: box-identical class must be resolved analytically, not by a fabricated zero row`);
        for (const [g, row] of Object.entries(views.byGroup)) {
          const groupViews = groupMap.get(g) || [];
          let best = null;
          for (const c of groupViews) {
            const expected = expectedAnalyticRow(c, change.partId);
            if (!expected) continue;
            if (!best || expected.strength > best.strength) best = expected;
          }
          assert.ok(best, `${scenarioId}/${g}: the analytic row must be derivable from the baseline raster`);
          assert.equal(row.mine, best.mine, `${scenarioId}/${g}: owned pixel count`);
          assert.equal(row.sourceMissing, best.sourceMissing, `${scenarioId}/${g}: missing count`);
          assert.equal(row.sourceSurplus, best.sourceSurplus, `${scenarioId}/${g}: surplus count`);
          assert.equal(row.gainPixels, best.gainPixels, `${scenarioId}/${g}: gain pixels`);
          assert.ok(Math.abs(row.strength - best.strength) < 1e-6, `${scenarioId}/${g}: strength`);
          assert.equal(row.analytic, true, 'analytic rows must be marked as analytic');
          assert.equal(row.measured, false, 'analytic rows must never be presented as raster measurements');
          analyticRows += 1;
          checked += 1;
          if (row.gainPixels !== 0) nonZeroRows += 1;
          // An analytic row can never be a positive vote: sourceMissing is
          // structurally 0 for an owned pixel set.
          assert.equal(row.sourceMissing, 0, 'analytic rows must not manufacture support');
          assert.ok(row.strength <= 0, 'analytic rows must never carry a positive gain');
        }
      }
      assert.ok(checked > 0, `${scenarioId}: the fixture must contain box-identical classes to verify`);
    });
  }
  assert.ok(analyticRows > 0, 'analytic rows must actually be produced');
  assert.ok(nonZeroRows > 0,
    'the old fabricated all-zero row was wrong for instances whose own region contains surplus');
});

test('P56A-R: 同盒候选的解析证据永远不会升级为 supported（不得误计支持）', async () => {
  await withFixture('translationBom', async (fixture) => {
    const a = enumerateGlobalPositionCandidates(fixture.model, catalog, fixture.contexts, { evidencePolicy: 'complete' });
    assert.equal(a.ok, true, JSON.stringify(a.errors));
    const baselineById = new Map(fixture.model.parts.map((p) => [p.id, p]));
    let analyticClasses = 0;
    for (const h of a.hypotheses) {
      const change = h.changes[0];
      const before = baselineById.get(change.partId);
      if (!before || exactBoxes(change.after) !== exactBoxes(before)) continue;
      analyticClasses += 1;
      assert.notEqual(h.positionEvidence.tier, 'supported',
        'a box-identical class may never be supported by an analytic row');
      for (const row of Object.values(h.positionEvidence.views.byGroup)) {
        assert.ok(row.strength <= 0);
      }
    }
    assert.ok(analyticClasses > 0, 'the fixture must contain box-identical classes');
  });
});

/* ───────────────────────── 3. genuine tie control (real views, real budget) ───────────────────────── */

test('P56A-R: 真平局对照：两个同样受支持的不同可行姿态 ⇒ bestId=null，且不是因为预算截断', async () => {
  await withFixture('symmetricTie', async (fixture) => {
    const solved = solveGlobalAssembly(fixture.model, catalog, fixture.contexts, {
      mode: 'photo', maxTrials: 32, evidencePolicy: 'complete',
    });
    assert.equal(solved.ok, true, JSON.stringify(solved.errors));
    // real, non-empty, valid multi-view evidence
    assert.ok(solved.stats.views.registered >= 2, JSON.stringify(solved.stats.views));
    assert.ok(solved.stats.views.independentGroups >= 2, JSON.stringify(solved.stats.views));
    assert.equal(solved.stats.views.unmeasured, 0, 'every admitted candidate must be measured');
    // sufficient budget: no truncation of any kind
    assert.equal(solved.truncated, false, JSON.stringify(solved.stats.decisionReasons));
    assert.ok(!solved.stats.decisionReasons.includes('budget-truncated'));
    assert.ok(!solved.stats.decisionReasons.includes('evidence-coverage-truncated'));
    // the tie itself: two different, equally supported feasible poses
    assert.equal(solved.decision, 'ambiguous', JSON.stringify(solved.stats.decisionReasons));
    assert.equal(solved.bestId, null, 'a genuine tie must not produce a bestId');
    assert.ok(solved.stats.decisionReasons.includes('top-candidates-tied'),
      JSON.stringify(solved.stats.decisionReasons));
    const scored = solved.rows.filter((r) => r.total !== null && r.total !== undefined);
    assert.ok(scored.length >= 2, 'the tie needs at least two scored candidates');
    assert.equal(scored[0].total, scored[1].total, 'the two tied candidates must score identically');
    assert.equal(scored[0].posScore, scored[1].posScore);
    assert.ok(scored[0].support >= 2 && scored[1].support >= 2, 'both tied candidates must be supported by ≥2 independent groups');
    const poses = scored.slice(0, 2).map((r) => {
      const h = solved.hypotheses.find((x) => x.id === r.id);
      return JSON.stringify(h.changes.map((c) => [c.partId, c.after.at, c.after.rot ?? 0]));
    });
    assert.notEqual(poses[0], poses[1], 'the two tied candidates must be DIFFERENT poses');
  });
});

test('P56A-R: 真平局对照在 default 策略下同样弃权（不得因为预算截断而“假装有结论”）', async () => {
  await withFixture('symmetricTie', async (fixture) => {
    const solved = solveGlobalAssembly(fixture.model, catalog, fixture.contexts, {
      mode: 'photo', maxTrials: 32,
    });
    assert.equal(solved.bestId, null);
    assert.ok(solved.decision === 'ambiguous' || solved.decision === 'insufficient');
  });
});

/* ───────────────────────── 2. partial evidence / truncation with REAL views ───────────────────────── */

test('P56A-R: 真实多视角下预算截断会标记不完整证据，并阻止唯一推荐', async () => {
  // A wide deck with many bricks ⇒ many candidate classes ⇒ the hard raster
  // cap (96) really bites inside a class. Real views, real budget.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p56a-wide-'));
  try {
    const build = (studs) => {
      const b = createBuilder({ catalog, meta: { name: 'p56a-wide', front: '+z' } });
      b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
      studs.forEach((stud, i) => b.add('3005', 14, { id: `b${i}`, on: 'deck', stud, step: 2 }));
      return b.model();
    };
    const baseline = build([0, 4, 8, 12, 16, 20]);
    const truth = build([2, 6, 10, 14, 18, 22]);
    const fixture = await writeFixture(dir, baseline, truth);
    const model = JSON.parse(fs.readFileSync(fixture.modelFile, 'utf8'));
    const photos = JSON.parse(fs.readFileSync(fixture.photosFile, 'utf8'));
    const contexts = await loadContexts(model, photos, fixture.photosDir, fixture.modelFile);
    assert.ok(contexts.length >= 2, 'the wide fixture must register real views');

    const a = enumerateGlobalPositionCandidates(model, catalog, contexts, { evidencePolicy: 'complete' });
    assert.equal(a.ok, true, JSON.stringify(a.errors));
    assert.equal(a.stats.views.truncated, true, 'the hard raster cap must really bite on this fixture');
    assert.ok(a.stats.views.rasters <= 96, 'the raster cap is never relaxed');
    const incomplete = a.hypotheses.filter((h) => h.positionEvidence.views.incomplete === true);
    assert.ok(incomplete.length > 0, 'truncated classes must be disclosed as incomplete evidence');
    for (const h of incomplete) {
      const views = h.positionEvidence.views;
      assert.ok(views.capped === true || views.failedViews > 0 || views.partialGroups > 0,
        'an incomplete class must say WHY it is incomplete');
      assert.ok(views.evidenceMethod === 'measured' || views.evidenceMethod === 'analytic-owner-equivalence');
    }

    const solved = solveGlobalAssembly(model, catalog, contexts, { mode: 'photo', maxTrials: 32, evidencePolicy: 'complete' });
    assert.equal(solved.bestId, null, 'incomplete evidence must block a unique recommendation');
    assert.equal(solved.decision, 'ambiguous');
    assert.ok(solved.stats.decisionReasons.includes('evidence-incomplete')
      || solved.stats.decisionReasons.includes('budget-truncated')
      || solved.stats.decisionReasons.includes('evidence-coverage-truncated'),
    JSON.stringify(solved.stats.decisionReasons));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P56A-R: C 侧对不完整证据 fail-closed（生产 B + 注入 A）', async () => {
  const { evaluateGlobalConnections } = await import('../src/core/repair/global-connection-evidence.js');
  const b = createBuilder({ catalog, meta: { name: 'p56a-incomplete', front: '+z' } });
  b.add('3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 14, { id: 'brick', on: 'deck', stud: 0, step: 2 });
  const model = b.model();
  // A real, physically valid candidate pose (production enumeration, no views).
  const real = enumerateGlobalPositionCandidates(model, catalog, undefined, { photoEvidence: false });
  assert.equal(real.ok, true, JSON.stringify(real.errors));
  assert.ok(real.hypotheses.length > 0, 'the model must offer a real candidate');
  const source = real.hypotheses[0];
  const hyp = (incomplete) => ({
    id: source.id,
    kind: source.kind,
    subkind: source.subkind,
    changes: source.changes,
    changedParts: source.changedParts,
    positionDelta: source.positionDelta,
    positionEvidence: {
      kind: source.kind,
      tier: 'supported',
      score: 30,
      views: {
        used: true,
        groups: ['g1', 'g2'],
        byGroup: {
          g1: { view: 'v1', group: 'g1', mine: 10, sourceMissing: 5, sourceSurplus: 0, gainPixels: 5, strength: 0.01 },
          g2: { view: 'v2', group: 'g2', mine: 10, sourceMissing: 5, sourceSurplus: 0, gainPixels: 5, strength: 0.01 },
        },
        conflict: false,
        omittedViews: 0,
        capped: false,
        rasters: 2,
        strength: 0.02,
        incomplete,
        failedViews: incomplete ? 1 : 0,
        partialGroups: incomplete ? 1 : 0,
        measuredGroups: 2,
        evidenceMethod: 'measured',
      },
    },
  });
  const shell = (hyps) => ({
    format: 'brickkit-global-position-candidates/1',
    ok: true,
    errors: [],
    warnings: [],
    truncated: false,
    decision: 'review-candidate',
    bestId: null,
    hypotheses: hyps,
    rows: [],
    stats: { evidence: { groups: 2, supportedGroups: 2 }, views: { registered: 6, usable: 6, truncated: false, rasterCap: 96 } },
    limitations: [],
    identityAccepted: false,
    applied: 0,
  });
  const opts = { maxTrials: 4, deps: { positionCandidates: () => shell([hyp(true)]), connectionEvidence: evaluateGlobalConnections } };
  const incompleteOut = solveGlobalAssembly(model, catalog, undefined, opts);
  assert.equal(incompleteOut.decision, 'ambiguous', JSON.stringify(incompleteOut.stats.decisionReasons));
  assert.equal(incompleteOut.bestId, null, 'incomplete evidence must block a unique recommendation');
  assert.ok(incompleteOut.stats.decisionReasons.includes('evidence-incomplete'),
    JSON.stringify(incompleteOut.stats.decisionReasons));
  assert.ok(incompleteOut.hypotheses.every((h) => h.positionEvidence.incomplete === true),
    'the incomplete marker must be disclosed in the hypothesis payload');

  const completeOut = solveGlobalAssembly(model, catalog, undefined, {
    ...opts,
    deps: { positionCandidates: () => shell([hyp(false)]), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(completeOut.hypotheses.length >= 1, true);
  assert.equal(completeOut.hypotheses[0].positionEvidence.incomplete, false);
});
