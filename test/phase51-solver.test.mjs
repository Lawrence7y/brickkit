// Phase 51 C: bounded joint solver over global position (A) + connection (B) evidence.
// Real production builder + real catalog + real Phase 51 B for physics; deterministic
// test doubles are injected for Phase 51 A (and, where a gate must be unit-tested,
// for B) exactly like the Phase 50 C deps pattern. Read-only, deterministic,
// input-frozen, no network, no truth, no writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { recompute } from '../src/core/assembly/mounts.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import {
  GLOBAL_ASSEMBLY_FORMAT,
  GLOBAL_ASSEMBLY_LIMITS,
  replayGlobalAssemblyHypothesis,
  solveGlobalAssembly,
} from '../src/core/repair/solve-global-assembly.js';
import { evaluateGlobalConnections } from '../src/core/repair/global-connection-evidence.js';

const require = createRequire(import.meta.url);

/** Phase 51 A may still be mid-integration (parallel worker): load defensively. */
function tryLoadA() {
  try {
    const mod = require('../src/core/repair/global-position-candidates.js');
    return typeof mod?.enumerateGlobalPositionCandidates === 'function' ? mod.enumerateGlobalPositionCandidates : null;
  } catch {
    return null;
  }
}

const read = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));

const catalog = {
  parts: mergeCatalogParts(read('../catalog/parts-ldraw.json').parts, read('../catalog/parts.json').parts),
  colors: read('../catalog/colors.json').colors,
};

const SHELL_KEYS = [
  'format', 'ok', 'errors', 'warnings', 'truncated', 'decision', 'bestId',
  'hypotheses', 'rows', 'stats', 'limitations', 'identityAccepted', 'applied',
];
const DECISIONS = new Set(['review-candidate', 'ambiguous', 'insufficient', 'keep']);
// Fields that must never appear anywhere in a C report.
const FORBIDDEN = [
  'owners', 'rgba', 'mask', 'masks', 'image', 'images', 'pixel', 'pixels',
  'file', 'files', 'path', 'paths', 'dir', 'maskDir', 'photoFile', 'photoSha256',
  'buffer', 'buffers', 'raw', 'bytes', 'frame', 'frames', 'registration',
  'context', 'contexts', 'tmp', 'temp', 'timestamp', 'truth', 'groundTruth',
];

// ── fixtures (real builder, strictly valid) ──

function deckCapModel(stud = 1) {
  const b = createBuilder({ catalog, meta: { name: 'p51c-deck-cap', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3005', 4, { id: 'cap', on: 'deck', stud, step: 2 });
  return b.model();
}

function deckChainModel() {
  const b = createBuilder({ catalog, meta: { name: 'p51c-chain', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 4, { id: 'mid', on: 'deck', stud: 8, step: 2 });
  b.add('3024', 1, { id: 'top', on: 'mid', stud: 0, step: 3 });
  return b.model();
}

function twoCapsModel() {
  const b = createBuilder({ catalog, meta: { name: 'p51c-two-caps', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3005', 4, { id: 'cap1', on: 'deck', stud: 1, step: 2 });
  b.add('3005', 4, { id: 'cap2', on: 'deck', stud: 5, step: 2 });
  return b.model();
}

const assertStrictBaseline = (model) => {
  const report = validate(clone(model), catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `fixture must be strictly valid: ${JSON.stringify(report.errors)}`);
  return report;
};

/**
 * Exact solved pose of a probe part snapped onto `parent` at `stud` (with the
 * given rot) from the production builder — hand-written coordinates would
 * drift against the recompute snap solver and fail Phase 51 B.
 */
function solvedPose(partNo, parent, stud, rot = 0) {
  const b = createBuilder({ catalog, meta: { name: 'p51c-pose-probe', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add(partNo, 4, { id: 'probe', on: parent, stud, rot, step: 2 });
  const p = clone(b.model().parts.find((x) => x.id === 'probe'));
  return { snap: p.snap, at: p.at, rot: p.rot ?? rot, up: p.up || '+y' };
}

/**
 * Build change entries whose declared poses match the recompute solution
 * exactly: patches are applied on a clone, the model is re-solved, and each
 * patched part is re-read from the solved state (so a moved parent carries
 * its snapped children's solved poses inside the same hypothesis). The
 * baseline is never mutated; an empty patch just re-emits the solved pose.
 */
function consistentChanges(model, patches) {
  const cand = clone(model);
  for (const [partId, patch] of patches) {
    const p = cand.parts.find((x) => x.id === partId);
    assert.ok(p, `consistentChanges: unknown part ${partId}`);
    // an explicitly declared `snap: undefined` removes the snap declaration;
    // an empty patch just re-emits the solved pose below
    if (Object.hasOwn(patch, 'snap') && patch.snap === undefined) delete p.snap;
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'snap' && v === undefined) continue;
      p[k] = clone(v);
    }
  }
  const solved = recompute(clone(cand), catalog);
  return patches.map(([partId]) => ({ partId, after: clone(solved.parts.find((x) => x.id === partId)) }));
}

// ── deterministic Phase 51 A double (factory) ──

const evidenceOf = ({ groups = [], strengths = [], tier, conflict = false, capped = false, used = true }) => ({
  tier: tier ?? (conflict ? 'conflict' : groups.length >= 2 ? 'supported' : groups.length === 1 ? 'single-group' : 'none'),
  score: 0,
  views: {
    used,
    capped,
    conflict,
    groups,
    byGroup: Object.fromEntries(groups.map((g, i) => [g, { group: g, strength: strengths[i] ?? 0.0001 }])),
    strength: strengths.reduce((a, b2) => a + b2, 0),
  },
});

const hypOf = (model, id, kind, patches, evidence) => ({
  id,
  kind,
  changes: consistentChanges(model, patches),
  positionEvidence: evidence,
});

const fakeA = (hypotheses, shell = {}) =>
  (model, catalogArg, contexts, options) => {
    shell.lastOptions = options;
    return {
      format: 'brickkit-global-position-candidates/1',
      ok: shell.ok ?? true,
      errors: shell.errors ?? [],
      warnings: shell.warnings ?? [],
      truncated: shell.truncated ?? false,
      decision: shell.decision ?? 'ambiguous',
      bestId: null,
      hypotheses,
      rows: [],
      stats: shell.stats ?? { contexts: { registered: shell.registered ?? 0, usable: shell.registered ?? 0, independentGroups: shell.independentGroups ?? null } },
      limitations: [],
      identityAccepted: false,
      applied: 0,
    };
  };

// ── deterministic Phase 51 B double (only for hard-gate unit tests) ──

const fakeB = (perCandidate, baselineOverrides = {}) =>
  (model, catalogArg, candidates, options) => ({
    format: 'brickkit.phase51b.connections/1',
    ok: true,
    errors: [],
    warnings: [],
    truncated: false,
    baseline: {
      id: 'baseline',
      connectionEdges: [{ a: 'deck', b: 'cap', kind: 'rigid', count: 1 }],
      connectedComponents: [['cap', 'deck']],
      snapContactCount: 1,
      unsupportedContacts: [],
      physicalValid: true,
      reasons: [],
      ...baselineOverrides,
    },
    candidates: candidates.map((c) => ({
      id: c.id,
      connectionEdges: [{ a: 'deck', b: 'cap', kind: 'rigid', count: 1 }],
      connectedComponents: [['cap', 'deck']],
      snapContactCount: 1,
      unsupportedContacts: [],
      physicalValid: true,
      reasons: [],
      ...(perCandidate[c.id] ?? {}),
    })),
    stats: { candidates: candidates.length },
    limitations: [],
    identityAccepted: false,
    applied: 0,
    hypotheses: [],
  });

// ── shared assertions ──

function assertShellShape(out) {
  assert.deepEqual(Object.keys(out).sort(), SHELL_KEYS.slice().sort());
  assert.equal(out.format, GLOBAL_ASSEMBLY_FORMAT);
  assert.equal(typeof out.ok, 'boolean');
  assert.ok(Array.isArray(out.errors));
  assert.ok(Array.isArray(out.warnings));
  assert.equal(typeof out.truncated, 'boolean');
  assert.ok(DECISIONS.has(out.decision));
  assert.equal(out.identityAccepted, false);
  assert.equal(out.applied, 0);
  assert.ok(Array.isArray(out.limitations) && out.limitations.length >= 5);
  assert.ok(Array.isArray(out.hypotheses));
  assert.ok(Array.isArray(out.rows));
  assert.ok(out.bestId === null || typeof out.bestId === 'string');
}

const walkKeys = (value, visit, depth = 0) => {
  if (depth > 14 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) { for (const item of value) walkKeys(item, visit, depth + 1); return; }
  for (const [key, item] of Object.entries(value)) {
    visit(key, item);
    walkKeys(item, visit, depth + 1);
  }
};

function assertSanitized(out) {
  walkKeys(out, (key) => {
    assert.ok(!FORBIDDEN.includes(key), `forbidden sensitive field leaked: ${key}`);
  });
  const strings = [];
  walkKeys(out, (key, value) => { if (typeof value === 'string') strings.push(value); });
  for (const s of strings) {
    assert.ok(!/[A-Za-z]:\\|\.(png|jpg|jpeg|json|html)\b/i.test(s), `path-like string leaked: ${s}`);
  }
  // must be JSON-stable (no TypedArrays / undefined / cycles)
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out);
}

/* ═══════════════════════ tests ═══════════════════════ */

test('shell contract: exact keys, identityAccepted false, applied 0, sanitized output', () => {
  const model = deckCapModel();
  assertStrictBaseline(model);
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 4,
    deps: { positionCandidates: fakeA([]), connectionEvidence: fakeB({}) },
  });
  assertShellShape(out);
  assertSanitized(out);
});

test('平移错位：两视角支持的回位候选获得唯一建议，且可生产回放', () => {
  const model = deckCapModel(1);
  assertStrictBaseline(model);
  const fix = hypOf(model, 'P51-fix-translate', 'resnap',
    [['cap', solvedPose('3005', 'deck', 2)]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0003] }));
  const stay = hypOf(model, 'P51-stay-rotate', 'rotate',
    [['cap', { rot: 90 }]],
    evidenceOf({ groups: ['g1'], strengths: [0.0002] }));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 8,
    deps: { positionCandidates: fakeA([fix, stay], { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assertShellShape(out);
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.decision, 'review-candidate');
  assert.equal(out.bestId, 'P51-fix-translate');
  assert.equal(out.stats.truncated, false);
  const winner = out.hypotheses[0];
  assert.equal(winner.id, 'P51-fix-translate');
  assert.equal(winner.positionEvidence.supportViews, 2);
  assert.ok(winner.positionDelta);
  assert.ok(Array.isArray(winner.connectionEdges) && winner.connectionEdges.length > 0);
  assert.ok(winner.scores.total > out.hypotheses[1].scores.total);
  // runner-up margin respected
  assert.ok(out.rows[0].total - out.rows[1].total >= 0.05);
  // production replay of the winning hypothesis is exact
  const replayed = replayGlobalAssemblyHypothesis(model, winner, catalog);
  assert.equal(replayed.parts.length, model.parts.length);
  const cap = replayed.parts.find((p) => p.id === 'cap');
  assert.equal(cap.snap.stud, 2);
  const replayReport = validate(replayed, catalog, STRICT_OPTS);
  assert.equal(replayReport.ok, true, JSON.stringify(replayReport.errors));
});

test('旋转错位：回正候选在 B 真实物理核验后唯一胜出', () => {
  const b = createBuilder({ catalog, meta: { name: 'p51c-rot', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 4, { id: 'wing', on: 'deck', stud: 8, rot: 90, step: 2 });
  const model = b.model();
  assertStrictBaseline(model);
  const fix = hypOf(model, 'P51-fix-rot', 'rotate',
    [['wing', solvedPose('3004', 'deck', 8, 0)]],
    evidenceOf({ groups: ['v1', 'v2'], strengths: [0.0005, 0.0004] }));
  const wrong = hypOf(model, 'P51-wrong-rot', 'rotate',
    [['wing', solvedPose('3004', 'deck', 8, 180)]],
    evidenceOf({ groups: ['v1'], strengths: [-0.0001] }));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 8,
    deps: { positionCandidates: fakeA([fix, wrong], { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.decision, 'review-candidate');
  assert.equal(out.bestId, 'P51-fix-rot');
  assert.equal(out.hypotheses[0].changedParts[0], 'wing');
});

test('面贴候选被真实 B 淘汰：合法刚性扣合优于面接触', () => {
  const model = deckCapModel(1);
  assertStrictBaseline(model);
  const rigid = hypOf(model, 'P51-rigid', 'resnap',
    [['cap', solvedPose('3005', 'deck', 2)]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004] }));
  const faceTouch = hypOf(model, 'P51-facetouch', 'translate',
    [['cap', { snap: undefined, at: [8, 0, 0] }]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0009, 0.0009] }));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 8,
    deps: { positionCandidates: fakeA([faceTouch, rigid], { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  // The face-touch candidate had the strongest photo evidence but is eliminated outright.
  const faceRow = out.rows.find((r) => r.id === 'P51-facetouch');
  assert.ok(faceRow, 'face-touch candidate must appear in rows');
  assert.equal(faceRow.eliminated, 'physical-invalid');
  const rigidRow = out.rows.find((r) => r.id === 'P51-rigid');
  assert.equal(rigidRow.eliminated, null);
  assert.equal(out.decision, 'review-candidate');
  assert.equal(out.bestId, 'P51-rigid');
  const blockedCodes = out.stats.blocked.map((b2) => b2.code);
  assert.ok(blockedCodes.includes('physical-invalid'), JSON.stringify(out.stats.blocked));
});

test('错误局部连接淘汰：拆散模型的候选即使证据最强也不可入选', () => {
  const model = deckChainModel();
  assertStrictBaseline(model);
  const disconnect = hypOf(model, 'P51-disconnect', 'translate',
    [['mid', { snap: undefined, at: [0, 1, 6] }], ['top', {}]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.009, 0.009] }));
  const repair = hypOf(model, 'P51-repair', 'resnap',
    [['mid', solvedPose('3004', 'deck', 12)], ['top', {}]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0003] }));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 8,
    deps: { positionCandidates: fakeA([disconnect, repair], { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  const badRow = out.rows.find((r) => r.id === 'P51-disconnect');
  assert.equal(badRow.eliminated, 'physical-invalid');
  assert.equal(out.decision, 'review-candidate');
  assert.equal(out.bestId, 'P51-repair');
});

test('硬约束单元化：拆分模型与无扣合候选分别被门 2/4 淘汰', () => {
  const model = deckCapModel(1);
  const patchesFor = (rot) => [['cap', { rot }]];
  const A = fakeA([
    hypOf(model, 'P51-split', 'translate', patchesFor(90), evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004] })),
    hypOf(model, 'P51-dangle', 'translate', patchesFor(180), evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004] })),
    hypOf(model, 'P51-looseedge', 'translate', patchesFor(270), evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004] })),
  ], { independentGroups: 2 });
  const B = fakeB({
    // candidate splits the single baseline component in two
    'P51-split': { physicalValid: true, connectedComponents: [['cap'], ['deck']] },
    // cap keeps its component but its only graph edge is gone → dangling repair
    'P51-dangle': { physicalValid: true, connectedComponents: [['cap', 'deck']], connectionEdges: [] },
    // cap's only edge goes to an unrelated pair — the changed part stays dangling
    'P51-looseedge': { physicalValid: true, connectedComponents: [['cap', 'deck']], connectionEdges: [{ a: 'deck', b: 'ghost', kind: 'rigid', count: 1 }] },
  });
  const out = solveGlobalAssembly(model, catalog, undefined, { maxTrials: 8, deps: { positionCandidates: A, connectionEvidence: B } });
  const byId = Object.fromEntries(out.rows.map((r) => [r.id, r]));
  assert.equal(byId['P51-split'].eliminated, 'disconnects-model');
  assert.equal(byId['P51-dangle'].eliminated, 'changed-part-disconnected');
  assert.equal(byId['P51-looseedge'].eliminated, 'changed-part-disconnected');
  assert.equal(out.decision, 'keep');
  assert.equal(out.bestId, null);
  assert.deepEqual(out.stats.decisionReasons, ['no-feasible-candidate']);
});

test('物理失败优先：physicalValid:false 淘汰不受位置证据影响', () => {
  const model = deckCapModel(1);
  const A = fakeA([hypOf(model, 'P51-phys-bad', 'rotate', [['cap', { rot: 180 }]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.009, 0.009] }))], { independentGroups: 2 });
  const B = fakeB({ 'P51-phys-bad': { physicalValid: false, reasons: ['new-structural-error'] } });
  const out = solveGlobalAssembly(model, catalog, undefined, { maxTrials: 4, deps: { positionCandidates: A, connectionEvidence: B } });
  assert.equal(out.decision, 'keep');
  assert.equal(out.rows[0].eliminated, 'physical-invalid');
});

test('多解弃权：两个对称候选并列时 ambiguous 且不给 bestId', () => {
  const model = deckCapModel(1);
  const a = hypOf(model, 'P51-to-stud2', 'resnap', [['cap', solvedPose('3005', 'deck', 2)]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004] }));
  const b2 = hypOf(model, 'P51-to-stud6', 'resnap', [['cap', solvedPose('3005', 'deck', 6)]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004] }));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 8,
    deps: { positionCandidates: fakeA([a, b2], { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.decision, 'ambiguous');
  assert.equal(out.bestId, null);
  assert.ok(out.stats.decisionReasons.includes('top-candidates-tied'));
});

test('单视角支持：只有一个独立视角组时不得唯一建议', () => {
  const model = deckCapModel(1);
  const fix = hypOf(model, 'P51-single-view', 'resnap', [['cap', solvedPose('3005', 'deck', 3)]],
    evidenceOf({ groups: ['g1'], strengths: [0.0008] }));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 4,
    deps: { positionCandidates: fakeA([fix], { independentGroups: 1 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.decision, 'ambiguous');
  assert.equal(out.bestId, null);
  assert.ok(out.stats.decisionReasons.includes('single-view-support'));
});

test('无证据：候选无视角组时 insufficient，不伪造建议', () => {
  const model = deckCapModel(1);
  const fix = hypOf(model, 'P51-noevidence', 'resnap', [['cap', solvedPose('3005', 'deck', 2)]],
    evidenceOf({ groups: [], strengths: [] }));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 4,
    deps: { positionCandidates: fakeA([fix], { independentGroups: 0 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.decision, 'insufficient');
  assert.equal(out.bestId, null);
  assert.ok(out.stats.decisionReasons.includes('no-photo-evidence'));
});

test('证据冲突：负强度视角组触发 conflict 弃权', () => {
  const model = deckCapModel(1);
  const fix = hypOf(model, 'P51-conflict', 'resnap', [['cap', solvedPose('3005', 'deck', 2)]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, -0.0002], conflict: true }));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 4,
    deps: { positionCandidates: fakeA([fix], { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.decision, 'ambiguous');
  assert.ok(out.stats.decisionReasons.includes('evidence-conflict'));
});

test('BOM/photo 域：bom 承接显式 partNumbers 并硬过滤，photo 拒绝 partNumbers', () => {
  const model = deckCapModel(1);
  const swapTo3004 = hypOf(model, 'P51-swap-3004', 'resnap',
    [['cap', { ...solvedPose('3004', 'deck', 2), part: '3004' }]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004] }));
  const swapTo3005 = hypOf(model, 'P51-swap-3005', 'resnap',
    [['cap', solvedPose('3005', 'deck', 2)]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0003, 0.0003] }));
  // bom + explicit domain: the 3004 swap is outside the domain and hard-filtered
  const out = solveGlobalAssembly(model, catalog, undefined, {
    mode: 'bom',
    partNumbers: ['3005'],
    maxTrials: 8,
    deps: { positionCandidates: fakeA([swapTo3004, swapTo3005], { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.stats.domain.mode, 'bom');
  assert.equal(out.stats.domain.explicitPartNumbers, 1);
  assert.ok(out.stats.domain.filtered >= 1);
  assert.equal(out.decision, 'review-candidate');
  assert.equal(out.bestId, 'P51-swap-3005');

  // photo mode rejects explicit partNumbers (fail closed)
  const bad = solveGlobalAssembly(model, catalog, undefined, {
    mode: 'photo',
    partNumbers: ['3005'],
    deps: { positionCandidates: fakeA([]), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.decision, 'insufficient');
  assert.ok(bad.errors.some((e) => e.code === 'part-numbers-require-bom'));

  // invalid mode rejected
  const badMode = solveGlobalAssembly(model, catalog, undefined, {
    mode: 'banana',
    deps: { positionCandidates: fakeA([]), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(badMode.ok, false);
  assert.ok(badMode.errors.some((e) => e.code === 'invalid-mode'));

  // unknown part number rejected against the merged catalog
  const unknown = solveGlobalAssembly(model, catalog, undefined, {
    mode: 'bom',
    partNumbers: ['99999'],
    deps: { positionCandidates: fakeA([]), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((e) => e.code === 'part-number-unknown'));
});

test('截断：评估预算耗尽时即使领先明确也必须弃权', () => {
  const model = deckCapModel(1);
  // Equal evidence keeps every bound at the admissible maximum, so the budget
  // (not the branch-and-bound bound) is what stops the evaluation.
  const hyps = [2, 3, 4, 5, 6, 7].map((stud) => hypOf(model, `P51-cand-${stud}`, 'resnap',
    [['cap', solvedPose('3005', 'deck', stud)]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0003] })));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 2,
    deps: { positionCandidates: fakeA(hyps, { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.stats.candidates.emitted, 6);
  assert.equal(out.stats.candidates.evaluated, 2);
  assert.ok(out.stats.pruning.budgetPruned > 0, JSON.stringify(out.stats.pruning));
  assert.equal(out.stats.truncated, true);
  assert.equal(out.truncated, true);
  assert.equal(out.decision, 'ambiguous');
  assert.equal(out.bestId, null);
  assert.ok(out.stats.decisionReasons.includes('budget-truncated'));
});

test('截断：A 上游 truncated 或栅格截断都阻止唯一建议', () => {
  const model = deckCapModel(1);
  const fix = hypOf(model, 'P51-capped', 'resnap', [['cap', solvedPose('3005', 'deck', 2)]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004], capped: true }));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 4,
    deps: { positionCandidates: fakeA([fix], { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.decision, 'ambiguous');
  assert.ok(out.stats.decisionReasons.includes('evidence-fallback'));

  const out2 = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 4,
    deps: {
      positionCandidates: fakeA([{ ...fix, id: 'P51-atrunc' }], { independentGroups: 2, truncated: true }),
      connectionEvidence: evaluateGlobalConnections,
    },
  });
  assert.equal(out2.decision, 'ambiguous');
  assert.ok(out2.stats.decisionReasons.includes('position-candidates-truncated'));
});

test('A 统计形状容错：栅格预算截断只在 stats.views.truncated 时也必须弃权', () => {
  // Real Phase 51 A signals raster-budget exhaustion ONLY via
  // stats.views.truncated (its top-level truncated stays false). C must catch
  // it: unmeasured candidates could have been better, so no unique advice.
  const model = deckCapModel(1);
  const fix = hypOf(model, 'P51-raster-cut', 'resnap', [['cap', solvedPose('3005', 'deck', 2)]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004] }));
  const shell = {
    independentGroups: 2,
    stats: {
      views: { registered: 6, usable: 6, truncated: true, rasters: 96 },
      evidence: { fromViews: true, groups: 2, supportedGroups: 2 },
    },
  };
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 4,
    deps: { positionCandidates: fakeA([fix], shell), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.truncated, true);
  assert.equal(out.decision, 'ambiguous');
  assert.equal(out.bestId, null);
  assert.ok(out.stats.decisionReasons.includes('photo-raster-budget-exhausted'));
  // tolerant stats reading: independentGroups comes from stats.evidence.groups
  assert.equal(out.stats.views.independentGroups, 2);
  assert.equal(out.stats.views.registered, 6);
});

test('证据覆盖门：栅格预算恰好打满时（无任何截断标记）未测量候选仍导致弃权', () => {
  // Real A boundary case: rasters === rasterCap exactly, top-level truncated
  // stays false, later candidates carry used:false + capped:false. C derives
  // the incomplete coverage itself from the admitted rows.
  const model = deckCapModel(1);
  const measured = hypOf(model, 'P51-measured', 'rotate', [['cap', { rot: 90 }]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004] }));
  const unmeasured = hypOf(model, 'P51-unmeasured', 'resnap', [['cap', solvedPose('3005', 'deck', 4)]],
    evidenceOf({ groups: [], strengths: [], used: false }));
  const shell = {
    stats: {
      views: { registered: 6, usable: 6, truncated: false, rasters: 96, rasterCap: 96 },
      evidence: { fromViews: true, groups: 2, supportedGroups: 2 },
    },
  };
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 4,
    deps: { positionCandidates: fakeA([measured, unmeasured], shell), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.truncated, true);
  assert.equal(out.stats.views.unmeasured, 1);
  assert.equal(out.decision, 'ambiguous');
  assert.equal(out.bestId, null);
  assert.ok(out.stats.decisionReasons.includes('evidence-coverage-truncated'));
  // full coverage stays clean: every candidate measured → no coverage truncation
  const full = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 4,
    deps: { positionCandidates: fakeA([measured], { ...shell, stats: { ...shell.stats, views: { ...shell.stats.views, truncated: false, rasters: 96, rasterCap: 96 } } }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(full.stats.views.unmeasured, 0);
  assert.ok(!full.stats.decisionReasons.includes('evidence-coverage-truncated'));
});

test('maxTrials=0：只做输入校验，直接 insufficient', () => {
  const model = deckCapModel(1);
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 0,
    deps: { positionCandidates: fakeA([]), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.ok, true);
  assert.equal(out.decision, 'insufficient');
  assert.ok(out.warnings.some((w) => w.code === 'trial-budget-zero'));
  assert.equal(out.stats.candidates.evaluated, 0);
});

test('锁：模型显式锁与 observations 锁都阻止候选改动（即使 A 忽略锁）', () => {
  const model = deckCapModel(1);
  model.protectedPartIds = ['cap'];
  const fix = hypOf(model, 'P51-ignores-locks', 'resnap', [['cap', solvedPose('3005', 'deck', 2)]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004] }));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 4,
    deps: { positionCandidates: fakeA([fix], { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.decision, 'keep');
  assert.equal(out.bestId, null);
  assert.ok(out.stats.blocked.some((b2) => b2.code === 'locked-target'));

  // observations-based user lock
  const model2 = deckCapModel(1);
  const out2 = solveGlobalAssembly(model2, catalog, undefined, {
    maxTrials: 4,
    observations: { lockedFacts: [{ authority: 'user-confirmed', key: 'cap-placed', partIds: ['cap'] }] },
    deps: { positionCandidates: fakeA([{ ...fix, id: 'P51-obs-lock' }], { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out2.decision, 'keep');
  assert.ok(out2.stats.blocked.some((b2) => b2.code === 'locked-target'));
});

test('组合求解：错件回位与相撞组合都过真实 B；并列时弃权', () => {
  const model = twoCapsModel();
  assertStrictBaseline(model);
  const fix1 = hypOf(model, 'P51-fix-cap1', 'resnap', [['cap1', solvedPose('3005', 'deck', 0)]],
    evidenceOf({ groups: ['g1'], strengths: [0.0004] }));
  const fix2 = hypOf(model, 'P51-fix-cap2', 'resnap', [['cap2', solvedPose('3005', 'deck', 4)]],
    evidenceOf({ groups: ['g2'], strengths: [0.0004] }));
  const crash = hypOf(model, 'P51-crash-cap2', 'resnap', [['cap2', solvedPose('3005', 'deck', 1)]],
    evidenceOf({ groups: ['g2'], strengths: [0.0009] }));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 8,
    maxChanges: 2,
    deps: { positionCandidates: fakeA([fix1, fix2, crash], { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  // crash alone: cap2 moves onto cap1's occupied stud → real interpenetration
  const crashRow = out.rows.find((r) => r.id === 'P51-crash-cap2');
  assert.equal(crashRow.eliminated, 'physical-invalid');
  // both singles supported → totals tie (symmetric evidence) → ambiguous, no unique claim
  assert.equal(out.decision, 'ambiguous');
  // combo candidates were composed and physically evaluated by real B
  const comboRows = out.rows.filter((r) => r.id.startsWith('X51-'));
  assert.ok(comboRows.length >= 1, 'expected at least one bounded combo evaluation');
});

test('组合求解：联合候选以最弱成员的支持票数计，不继承并集虚票', () => {
  const model = twoCapsModel();
  const fix1 = hypOf(model, 'P51-one-view-1', 'resnap', [['cap1', solvedPose('3005', 'deck', 0)]],
    evidenceOf({ groups: ['g1'], strengths: [0.0004] }));
  const fix2 = hypOf(model, 'P51-one-view-2', 'resnap', [['cap2', solvedPose('3005', 'deck', 4)]],
    evidenceOf({ groups: ['g2'], strengths: [0.0004] }));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 8,
    maxChanges: 2,
    deps: { positionCandidates: fakeA([fix1, fix2], { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  const combo = out.hypotheses.find((h) => h.isCombo);
  if (combo) {
    assert.equal(combo.positionEvidence.supportViews, 1);
    assert.deepEqual(combo.members, ['P51-one-view-1', 'P51-one-view-2']);
    assert.equal(combo.changes.length, 2);
  }
  // both single fixes only have one view each → no unique recommendation either way
  assert.notEqual(out.decision, 'review-candidate');
});

test('输入冻结：model/catalog/contexts 在求解前后逐字节一致', () => {
  const model = deckCapModel(1);
  const contexts = [{ frame: { photoId: 'f1' }, registration: { status: 'registered' } }];
  const modelBefore = clone(model);
  const catalogBefore = clone(catalog);
  const contextsBefore = clone(contexts);
  solveGlobalAssembly(model, catalog, contexts, {
    maxTrials: 4,
    deps: {
      positionCandidates: fakeA([hypOf(model, 'P51-freeze', 'resnap', [['cap', solvedPose('3005', 'deck', 2)]],
        evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004] }))], { independentGroups: 2 }),
      connectionEvidence: evaluateGlobalConnections,
    },
  });
  assert.deepEqual(model, modelBefore);
  assert.deepEqual(catalog, catalogBefore);
  assert.deepEqual(contexts, contextsBefore);
});

test('输出脱敏：A 行内夹带的路径/禁用键/真值字段绝不进入报告', () => {
  const model = deckCapModel(1);
  const hostile = {
    ...hypOf(model, 'P51-hostile', 'resnap', [['cap', solvedPose('3005', 'deck', 2)]],
      evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004] })),
    truth: { answer: 'locked-at-stud-two' },
    photoFile: 'D:/secret/photos/front.png',
  };
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 4,
    deps: { positionCandidates: fakeA([hostile], { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assertSanitized(out);
  const serialized = JSON.stringify(out);
  assert.ok(!serialized.includes('secret'));
  assert.ok(!serialized.includes('locked-at-stud-two'));
});

test('deps 协议：缺一不可、未知注入点拒绝；畸形 A 结果失败关闭', () => {
  const model = deckCapModel(1);
  const partial = solveGlobalAssembly(model, catalog, undefined, {
    deps: { positionCandidates: fakeA([]) },
  });
  assert.equal(partial.ok, false);
  assert.ok(partial.errors.some((e) => e.code === 'invalid-deps'));

  const extra = solveGlobalAssembly(model, catalog, undefined, {
    deps: { positionCandidates: fakeA([]), connectionEvidence: evaluateGlobalConnections, extra: 1 },
  });
  assert.equal(extra.ok, false);
  assert.ok(extra.errors.some((e) => e.code === 'invalid-deps'));

  const malformedA = solveGlobalAssembly(model, catalog, undefined, {
    deps: { positionCandidates: () => ({ format: 'x', ok: true }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(malformedA.ok, false);
  assert.ok(malformedA.errors.some((e) => e.code === 'position-candidates-malformed'));

  const failingA = solveGlobalAssembly(model, catalog, undefined, {
    deps: {
      positionCandidates: fakeA([], { ok: false, errors: [{ code: 'boom', msg: '上游失败' }] }),
      connectionEvidence: evaluateGlobalConnections,
    },
  });
  assert.equal(failingA.ok, false);
  assert.ok(failingA.errors.some((e) => e.code.startsWith('position-candidates:')));
});

test('输入协议：非法 model/catalog/options/contexts 一律 insufficient', () => {
  const deps = { positionCandidates: fakeA([]), connectionEvidence: evaluateGlobalConnections };
  assert.equal(solveGlobalAssembly(null, catalog, undefined, { deps }).errors[0].code, 'invalid-model');
  assert.equal(solveGlobalAssembly(deckCapModel(), null, undefined, { deps }).errors[0].code, 'invalid-catalog');
  assert.equal(
    solveGlobalAssembly(deckCapModel(), catalog, undefined, { deps, maxTrials: -1 }).errors[0].code,
    'invalid-max-trials',
  );
  assert.equal(
    solveGlobalAssembly(deckCapModel(), catalog, 'not-an-array', { deps }).errors[0].code,
    'invalid-contexts',
  );
  assert.equal(solveGlobalAssembly(deckCapModel(), catalog, undefined, { deps: 'x' }).errors[0].code, 'invalid-deps');
});

test('基线必须严格合法：含结构错误的草稿失败关闭', () => {
  const b = createBuilder({ catalog, meta: { name: 'p51c-broken', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3005', 4, { id: 'far', at: [12, 0, 0], step: 2 }); // scattered part
  const broken = b.model();
  const out = solveGlobalAssembly(broken, catalog, undefined, {
    deps: { positionCandidates: fakeA([]), connectionEvidence: evaluateGlobalConnections },
  });
  assert.equal(out.ok, false);
  assert.ok(out.errors.some((e) => e.code === 'baseline-invalid'));
  assert.equal(out.decision, 'insufficient');
});

test('确定性：同一输入两次求解结果完全一致', () => {
  const model = deckCapModel(1);
  const makeHyps = () => [2, 3].map((stud) => hypOf(model, `P51-det-${stud}`, 'resnap',
    [['cap', solvedPose('3005', 'deck', stud)]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004 - (stud - 2) * 0.0001] })));
  const deps1 = { positionCandidates: fakeA(makeHyps(), { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections };
  const deps2 = { positionCandidates: fakeA(makeHyps(), { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections };
  const out1 = solveGlobalAssembly(model, catalog, undefined, { maxTrials: 4, deps: deps1 });
  const out2 = solveGlobalAssembly(model, catalog, undefined, { maxTrials: 4, deps: deps2 });
  assert.deepEqual(out1, out2);
});

test('生产接线：真实 A + 真实 B 全链路运行（无注入）', (t) => {
  const enumerateA = tryLoadA();
  const model = deckCapModel(1);
  const out = solveGlobalAssembly(model, catalog, undefined, { maxTrials: 6 });
  assertShellShape(out);
  if (!enumerateA) {
    // Phase 51 A not ready yet: the solver must fail closed, disclose the
    // missing module and never fabricate a recommendation.
    assert.equal(out.ok, false);
    assert.equal(out.decision, 'insufficient');
    assert.ok(out.errors.some((e) => e.code === 'module-unavailable' || e.code === 'module-missing-export'));
    assert.equal(out.bestId, null);
    t.skip('pending-integration: global-position-candidates.js 尚未就位（已验证失败关闭行为）');
    return;
  }
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.stats.modules.positionCandidates, 'module');
  assert.equal(out.stats.modules.connectionEvidence, 'module');
  assert.equal(out.stats.candidates.emitted > 0, true);
  // No registered views in this smoke → no unique recommendation may be claimed.
  assert.equal(out.decision, 'insufficient');
  assert.equal(out.bestId, null);
});

test('生产接线：真实 A 枚举上限与 mode/partNumbers 选项被传递且不崩溃', (t) => {
  const enumerateA = tryLoadA();
  if (!enumerateA) {
    t.skip('pending-integration: global-position-candidates.js 尚未就位');
    return;
  }
  const model = deckChainModel();
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxCandidates: 4,
    maxTrials: 4,
    mode: 'bom',
    partNumbers: ['3004', '3024', '3035'],
  });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(out.stats.budgets.maxCandidates, 4);
  assert.equal(out.stats.domain.mode, 'bom');
  assert.equal(out.stats.domain.explicitPartNumbers, 3);
});

test('replayGlobalAssemblyHypothesis：合法回放精确，非法输入中文报错', () => {
  const model = deckCapModel(1);
  const hypothesis = {
    id: 'P51-replay-test',
    changes: consistentChanges(model, [['cap', solvedPose('3005', 'deck', 4)]]),
  };
  const replayed = replayGlobalAssemblyHypothesis(model, hypothesis, catalog);
  assert.equal(replayed.parts.find((p) => p.id === 'cap').snap.stud, 4);
  assert.throws(() => replayGlobalAssemblyHypothesis(model, { changes: [{ partId: 'ghost', after: {} }] }, catalog), /不存在/);
  assert.throws(() => replayGlobalAssemblyHypothesis(model, { changes: [] }, catalog), /changes/);
});

test('上限披露：行数与假设数受 GLOBAL_ASSEMBLY_LIMITS 约束', () => {
  const model = deckCapModel(1);
  const hyps = Array.from({ length: 10 }, (_, i) => hypOf(model, `P51-cap-${i}`, 'resnap',
    [['cap', solvedPose('3005', 'deck', 2 + i)]],
    evidenceOf({ groups: ['g1', 'g2'], strengths: [0.0004, 0.0004] })));
  const out = solveGlobalAssembly(model, catalog, undefined, {
    maxTrials: 10,
    deps: { positionCandidates: fakeA(hyps, { independentGroups: 2 }), connectionEvidence: evaluateGlobalConnections },
  });
  assert.ok(out.rows.length <= GLOBAL_ASSEMBLY_LIMITS.maxRows);
  assert.ok(out.hypotheses.length <= GLOBAL_ASSEMBLY_LIMITS.maxHypotheses);
  // symmetric candidates stay tied → abstain
  assert.equal(out.decision, 'ambiguous');
});
