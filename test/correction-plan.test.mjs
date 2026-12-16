/**
 * Phase 36 C regression tests: planCorrections + rankCorrections.
 *
 * Self-contained synthetic fixtures only; no out/ files, no network, no real photos.
 * Sibling stages (Phase 34 review, Phase 35 locations, Phase 36 A physical, Phase 36 B visual)
 * are represented by fresh contract-shaped stubs built in this file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  planCorrections,
  rankCorrections,
  CORRECTION_PLAN_THRESHOLDS,
  CORRECTION_RANK_THRESHOLDS,
} from '../src/core/repair/correction-plan.js';

// ───────────────────────────── helpers

const shaOf = (tag) => createHash('sha256').update(String(tag)).digest('hex');
const clone = (value) => JSON.parse(JSON.stringify(value));

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function assertJsonSafe(value, label = 'root') {
  assert.ok(!ArrayBuffer.isView(value), `${label} must not expose a typed array`);
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonSafe(item, `${label}[${index}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) assertJsonSafe(child, `${label}.${key}`);
    return;
  }
  assert.ok(value === null || ['string', 'number', 'boolean'].includes(typeof value), `${label} must be JSON scalar`);
}

function assertDeterministicJson(value) {
  assertJsonSafe(value);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value);
}

function codes(issues) {
  return (issues || []).map((issue) => issue.code);
}

function targetOf(result, partId) {
  return result.targets.find((target) => target.partId === partId);
}

function decisionOf(result, partId) {
  return result.decisions.find((decision) => decision.partId === partId);
}

function actionCodes(result) {
  return result.actions.map((action) => action.code);
}

// ── model / catalog

function modelOf(parts, extra = {}) {
  return { format: 'brickbuild', version: '0.2', parts, ...extra };
}

function modelPart(id, part = '3001', overrides = {}) {
  return { id, part, color: 4, at: [0, 0, 0], rot: 0, up: '+y', ...overrides };
}

function catalogOf(defs) {
  return { parts: Object.fromEntries(defs.map((def) => [def.partId, def])) };
}

// ── review (Phase 34 shape)

function reviewOf(rows, extra = {}) {
  return { ok: true, errors: [], warnings: [], photos: [], stats: {}, requests: [], parts: rows, ...extra };
}

function reviewRow(partId, part = '3001', overrides = {}) {
  return {
    partId,
    part,
    status: overrides.status ?? 'inferred',
    effectiveLocked: overrides.effectiveLocked ?? false,
    lockReason: overrides.lockReason ?? null,
    locked: overrides.locked ?? false,
    protected: overrides.protected ?? false,
    confirmedLock: overrides.confirmedLock ?? false,
    visibleEvidence: {
      status: 'none',
      evidenceKind: 'none',
      independentViewCount: 0,
      usableViewCount: 0,
      photoIds: [],
      ...(overrides.visibleEvidence || {}),
    },
    conflictReasons: overrides.conflictReasons ?? [],
    linkedPhotoIds: overrides.linkedPhotoIds ?? [],
    candidates: overrides.candidates ?? [],
    identityAccepted: false,
  };
}

function reviewCandidate(part, cls, provenance) {
  return { part, class: cls, hypothesis: true, observed: false, provenance };
}

// ── locations (Phase 35 shape)

function locationsOf(rows, extra = {}) {
  return { ok: true, errors: [], warnings: [], stats: {}, parts: rows, actions: [], ...extra };
}

function locEvidence(overrides = {}) {
  return {
    observations: overrides.observations ?? 0,
    usableObservations: overrides.usableObservations ?? 0,
    blockedObservations: overrides.blockedObservations ?? 0,
    independentGroups: overrides.independentGroups ?? 0,
    consistentGroups: overrides.consistentGroups ?? 0,
    mismatchGroups: overrides.mismatchGroups ?? 0,
    conflictGroups: overrides.conflictGroups ?? 0,
    unknownGroups: overrides.unknownGroups ?? 0,
  };
}

function locationRow(partId, overrides = {}) {
  const observations = overrides.observations ?? [];
  return {
    partId,
    part: '3001',
    inputLocked: overrides.inputLocked ?? false,
    status: overrides.status ?? (observations.length ? 'single-view' : 'unobserved'),
    colorVerdict: overrides.colorVerdict ?? 'unknown',
    independentViews: overrides.independentViews ?? 0,
    observations,
    evidence: overrides.evidence ?? locEvidence({ observations: observations.length }),
    identityAccepted: false,
  };
}

function observationOf(partId, photoId, overrides = {}) {
  return {
    partId,
    photoId,
    sha256: overrides.sha256 ?? shaOf(photoId),
    usable: overrides.usable ?? true,
    ownerPixels: overrides.ownerPixels ?? 40,
    coverage: overrides.coverage ?? 0.8,
    colorVerdict: overrides.colorVerdict ?? 'consistent',
    blockers: overrides.blockers ?? [],
    identityAccepted: false,
  };
}

// ── context (frame + registration shape from Phase 35 A)

function makeScene({ photoId, tag = photoId, w = 24, h = 16, az = 0, el = 0, status = 'registered' }) {
  const mask = new Uint8Array(w * h);
  const owners = new Int32Array(w * h).fill(-1);
  const ids = [];
  const indexByPart = new Map();
  const frame = {
    photoId,
    sha256: shaOf(tag),
    kind: 'exterior',
    w,
    h,
    rgba: new Uint8Array(w * h * 4),
    mask,
    az,
    el,
    roll: 0,
  };
  const registration = {
    photoId,
    sha256: frame.sha256,
    kind: 'exterior',
    w,
    h,
    status,
    reasons: [],
    pose: { az, el, roll: 0 },
    iou: 0.85,
    initialIoU: 0.7,
    transform: { scale: 1, dx: 0, dy: 0, roll: 0 },
    owners,
    ids,
  };
  const ownerIndex = (partId) => {
    if (!indexByPart.has(partId)) {
      indexByPart.set(partId, ids.length);
      ids.push(partId);
    }
    return indexByPart.get(partId);
  };
  const rect = (x0, y0, x1, y1, fn) => {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) fn(y * w + x);
    }
  };
  return {
    frame,
    registration,
    /** 归属给 partId；fg=false 时像素落在照片前景掩膜之外（excess projection）。 */
    paint(partId, x0, y0, x1, y1, { fg = true } = {}) {
      const index = ownerIndex(partId);
      rect(x0, y0, x1, y1, (i) => {
        owners[i] = index;
        mask[i] = fg ? 1 : 0;
      });
    },
    /** 仅前景掩膜、无归属（owners 保持 -1）→ 可作为邻近缺失掩膜证据。 */
    paintMaskOnly(x0, y0, x1, y1) {
      rect(x0, y0, x1, y1, (i) => {
        mask[i] = 1;
      });
    },
    /** 并列深度 -2：不归属任何实例。 */
    paintTied(x0, y0, x1, y1) {
      rect(x0, y0, x1, y1, (i) => {
        owners[i] = -2;
        mask[i] = 1;
      });
    },
    context() {
      return { frame, registration };
    },
  };
}

// ── rank stage stubs (Phase 36 A physical, Phase 36 B visual)

function poseOf(part, at, extra = {}) {
  return { part, at, rot: 0, up: '+y', ...extra };
}

function trialOf(trialId, partId, kind, status, overrides = {}) {
  return {
    trialId,
    partId,
    kind,
    before: overrides.before ?? poseOf('3001', [0, 0, 0]),
    after: overrides.after ?? poseOf('3001', [0, 0, 1]),
    status,
    reasons: overrides.reasons ?? [],
    identityAccepted: false,
    ...(overrides.extra || {}),
  };
}

function physicalOf(trials, stats = {}) {
  return {
    ok: true,
    errors: [],
    warnings: [],
    trials,
    stats: { evaluated: trials.length, truncated: false, ...stats },
  };
}

function compView(photoId, verdict, overrides = {}) {
  const gained = overrides.gainedPixels ?? (verdict === 'support' ? 6 : 0);
  const lost = overrides.lostPixels ?? (verdict === 'regression' ? 5 : 0);
  return {
    photoId,
    sha256: overrides.sha256 ?? shaOf(photoId),
    beforeError: overrides.beforeError ?? 20,
    afterError: overrides.afterError ?? 20 - gained + lost,
    gainedPixels: gained,
    lostPixels: lost,
    verdict,
  };
}

function comparisonOf(trialId, partId, verdict, overrides = {}) {
  const views = overrides.views ?? [];
  const supportViews = overrides.supportViews ?? views.filter((view) => view.verdict === 'support').length;
  const regressViews = overrides.regressViews ?? views.filter((view) => view.verdict === 'regression').length;
  const netPixels = overrides.netPixels ?? views.reduce((sum, view) => sum + view.gainedPixels - view.lostPixels, 0);
  return {
    trialId,
    partId,
    verdict,
    supportViews,
    regressViews,
    netPixels,
    reasons: [],
    views,
  };
}

function visualOf(comparisons, extra = {}) {
  return { ok: true, errors: [], warnings: [], comparisons, ...extra };
}

/** p1: visible, review region-conflict → selected 'conflict'; p2: locked; p3: hidden/unselected. */
function makeRankPlan() {
  const model = modelOf([
    modelPart('p1'),
    modelPart('p2'),
    modelPart('p3'),
  ]);
  const catalog = catalogOf([{ partId: '3001', size: [2, 4], h: 3, kind: 'brick' }]);
  const review = reviewOf([
    reviewRow('p1', '3001', {
      visibleEvidence: { status: 'single-view', evidenceKind: 'isolated-single-view', usableViewCount: 1, independentViewCount: 1, photoIds: ['d1'] },
      conflictReasons: [{ code: 'region-contradiction', kind: 'explicit-region', photoIds: ['d1'], msg: '局部区域显式矛盾' }],
      linkedPhotoIds: ['d1'],
    }),
    reviewRow('p2', '3001', { status: 'confirmed', effectiveLocked: true, confirmedLock: true, lockReason: 'status:confirmed' }),
    reviewRow('p3', '3001', {}),
  ]);
  const locations = locationsOf([
    locationRow('p1', {
      status: 'single-view',
      colorVerdict: 'consistent',
      independentViews: 1,
      observations: [observationOf('p1', 'ph1', { coverage: 0.9 })],
      evidence: locEvidence({ observations: 1, usableObservations: 1, independentGroups: 1, consistentGroups: 1 }),
    }),
    locationRow('p2', {}),
    locationRow('p3', {}),
  ]);
  const plan = planCorrections(model, catalog, { review, locations, contexts: [] });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.requests.map((req) => req.partId), ['p1']);
  return plan;
}

// ═════════════════════════════════════════════════════════════════════════
// planCorrections
// ═════════════════════════════════════════════════════════════════════════

test('plan: silhouette excess with consistent color flags wrong position; provenance + hypotheses kept; adjacent candidates bounded; deterministic and no mutation', () => {
  const model = modelOf([
    modelPart('p1'),
    modelPart('p2', '3001', { status: 'confirmed' }),
    modelPart('p3'),
  ]);
  const catalog = catalogOf([
    { partId: '3001', size: [2, 4], h: 3, kind: 'brick' },
    { partId: '3005', size: [2, 6], h: 3, kind: 'brick' },
    { partId: '3006', size: [2, 4], h: 2, kind: 'brick' },
    { partId: '3014', size: [2, 5], h: 3, kind: 'brick' },
    { partId: '3007', size: [2, 8], h: 3, kind: 'brick' },
    { partId: '3008', size: [1, 2], h: 3, kind: 'brick' },
    { partId: '3010', size: [2, 4], h: 1, kind: 'plate' },
    { partId: '3011', size: [2, 10], h: 3, kind: 'brick' },
    { partId: '3012', size: [2, 4], h: 9, kind: 'brick' },
  ]);
  const scene = makeScene({ photoId: 'ph1', w: 24, h: 16, az: 0, el: 0 });
  scene.paint('p1', 4, 4, 12, 8, { fg: true }); // 8x4 = 32 owned, all inside first
  // Re-paint right half outside foreground mask: 16 owned pixels outside (ratio 0.5 → flagged + clearSizeError)
  scene.paint('p1', 8, 4, 12, 8, { fg: false });
  const contexts = [scene.context()];

  const review = reviewOf([
    reviewRow('p1', '3001', {
      candidates: [
        reviewCandidate('3005', 'visual-linked', [{
          source: 'visual-linked',
          reason: '至少两个独立、显式链接的 isolated 视角给出同一目录件号',
          photoIds: ['D2', 'D1'],
          viewGroupIds: ['sha:d2', 'sha:d1'],
        }]),
        reviewCandidate('3006', 'geometric-only', [{
          source: 'same-size-hidden',
          reason: '同尺寸几何候选',
          sizeKey: '2x4h2',
          connectorScore: 4,
          sameFamily: true,
        }]),
      ],
    }),
    reviewRow('p2', '3001', { status: 'confirmed', effectiveLocked: true, confirmedLock: true, lockReason: 'status:confirmed' }),
    reviewRow('p3', '3001', {}),
  ]);
  const locations = locationsOf([
    locationRow('p1', {
      status: 'single-view',
      colorVerdict: 'consistent',
      independentViews: 1,
      observations: [observationOf('p1', 'ph1', { ownerPixels: 32, coverage: 0.9, colorVerdict: 'consistent' })],
      evidence: locEvidence({ observations: 1, usableObservations: 1, independentGroups: 1, consistentGroups: 1 }),
    }),
    locationRow('p2', {}),
    locationRow('p3', {}),
  ]);
  const input = { review, locations, contexts };
  const frozen = clone(input);
  deepFreeze(frozen);
  const a = planCorrections(model, catalog, input);
  const b = planCorrections(model, catalog, input);

  assert.deepEqual(a, b);
  assertDeterministicJson(a);
  assert.deepEqual(deepFreeze(clone(input)), frozen, 'inputs must not be mutated');
  assert.equal(a.ok, true);
  assert.deepEqual(a.errors, []);

  const p1 = targetOf(a, 'p1');
  assert.equal(p1.locked, false);
  assert.equal(p1.selected, true);
  assert.equal(p1.selectionType, 'silhouette');
  assert.equal(p1.silhouette.views.length, 1);
  assert.equal(p1.silhouette.views[0].photoId, 'ph1');
  assert.equal(p1.silhouette.views[0].ownerPixels, 32);
  assert.equal(p1.silhouette.views[0].insidePixels, 16);
  assert.equal(p1.silhouette.views[0].excessPixels, 16);
  assert.equal(p1.silhouette.views[0].excessRatio, 0.5);
  assert.equal(p1.silhouette.views[0].excessFlag, true);
  assert.equal(p1.silhouette.clearSizeError, true);
  assert.equal(p1.silhouette.excessDirections, 1);
  // 颜色一致也会报出位置/尺寸残差：不把颜色当作几何正确的证据
  assert.equal(p1.location.colorMismatch, false);
  assert.ok(p1.reasons.some((line) => line.includes('局部轮廓残差')));
  assert.ok(p1.reasons.some((line) => line.includes('与颜色是否一致无关')));
  assert.ok(!p1.signals.some((signal) => signal.code === 'color-mismatch' || signal.code === 'color-conflict'));

  // 候选：review 的 visual-linked 与同尺寸 geometric-only 均标为假设；相邻目录候选有界且不含无关替代
  const byPart = new Map(p1.candidates.map((cand) => [cand.part, cand]));
  assert.deepEqual([...byPart.keys()], ['3005', '3006', '3014']);
  assert.equal(byPart.get('3005').class, 'visual-linked');
  assert.equal(byPart.get('3005').hypothesis, true);
  assert.equal(byPart.get('3005').observed, false);
  assert.deepEqual(byPart.get('3005').sources, ['visual-linked']);
  assert.deepEqual(byPart.get('3005').provenance.find((p) => p.source === 'visual-linked').photoIds, ['D1', 'D2']);
  assert.equal(byPart.get('3006').class, 'geometric-only');
  assert.equal(byPart.get('3006').hypothesis, true);
  assert.equal(byPart.get('3006').observed, false);
  assert.deepEqual(byPart.get('3006').sources, ['same-size-hidden']);
  assert.equal(byPart.get('3014').class, 'adjacent-size-catalog');
  assert.equal(byPart.get('3014').hypothesis, true);
  assert.equal(byPart.get('3014').observed, false);
  for (const excluded of ['3010', '3011', '3012', '3008', '3007', '3001']) assert.ok(!byPart.has(excluded), `must not include ${excluded}`);

  assert.deepEqual(a.requests, [{ partId: 'p1', candidates: ['3005', '3006', '3014'] }]);

  const p2 = targetOf(a, 'p2');
  assert.equal(p2.locked, true);
  assert.equal(p2.selected, false);
  assert.equal(p2.excluded.code, 'locked');

  const p3 = targetOf(a, 'p3');
  assert.equal(p3.locked, false);
  assert.equal(p3.selected, false);
  assert.equal(p3.excluded.code, 'unobserved');

  assert.equal(a.stats.parts, 3);
  assert.equal(a.stats.selected, 1);
  assert.equal(a.stats.excluded.locked, 1);
  assert.equal(a.stats.excluded.unobserved, 1);
  assert.equal(a.stats.silhouette.partsWithExcess, 1);
  assert.deepEqual(a.stats.selectionTypes, { silhouette: 1 });
  assert.equal(a.identityAccepted, false);
  assert.equal(p1.guidance.includes('≥ 20°'), true);

  // 重排顶层输入数组后输出完全一致
  const shuffled = {
    review: { ...review, parts: [...review.parts].reverse() },
    locations: { ...locations, parts: [...locations.parts].reverse() },
    contexts: [...contexts].reverse(),
  };
  const c = planCorrections(model, catalog, shuffled);
  assert.deepEqual(c, a);
  const reversedModel = planCorrections({ ...model, parts: [...model.parts].reverse() }, catalog, input);
  assert.deepEqual(reversedModel, a);
});

test('plan: nearby missing mask evidence is attributed only when reliably (single owner within radius); tied -2 and far foreground ignored', () => {
  const scene = makeScene({ photoId: 'ph1', w: 16, h: 8, az: 0, el: 0 });
  scene.paint('p1', 0, 0, 3, 4, { fg: true }); // 3x4 = 12 owned inside
  scene.paint('p2', 6, 0, 9, 4, { fg: true }); // 3x4 = 12 owned inside
  scene.paintMaskOnly(3, 0, 4, 4); // column x=3: within 2 of p1 only → 4 missing for p1
  scene.paintMaskOnly(4, 0, 5, 3); // column x=4: within 2 of both p1 and p2 → ambiguous, attributed to nobody
  scene.paintMaskOnly(15, 7, 16, 8); // far foreground → unattributed
  scene.paintTied(0, 6, 2, 7); // tied depth -2 → never attributed

  const model = modelOf([modelPart('p1'), modelPart('p2')]);
  const catalog = catalogOf([{ partId: '3001', size: [2, 4], h: 3, kind: 'brick' }]);
  const review = reviewOf([reviewRow('p1'), reviewRow('p2')]);
  const locations = locationsOf([locationRow('p1'), locationRow('p2')]);

  const plan = planCorrections(model, catalog, { review, locations, contexts: [scene.context()] });
  assert.equal(plan.ok, true);
  const p1 = targetOf(plan, 'p1');
  const p2 = targetOf(plan, 'p2');

  assert.equal(p1.silhouette.views[0].missingPixels, 4);
  assert.equal(p1.silhouette.views[0].excessPixels, 0);
  assert.equal(p1.silhouette.views[0].missingFlag, true);
  assert.equal(p1.silhouette.missingPixels, 4);
  assert.equal(p1.selected, true);
  assert.equal(p1.selectionType, 'silhouette-missing');
  assert.ok(p1.reasons.some((line) => line.includes('邻近缺失掩膜')));

  assert.equal(p2.silhouette.views[0].missingPixels, 0);
  assert.equal(p2.selected, false);
  assert.equal(p2.excluded.code, 'no-signal');

  assert.deepEqual(plan.requests, [{ partId: 'p1', candidates: [] }]);
});

test('plan: low coverage is distinguished from color conflict and color mismatch; color alone never proves geometry', () => {
  const model = modelOf([modelPart('c1'), modelPart('c2'), modelPart('c3')]);
  const catalog = catalogOf([{ partId: '3001', size: [2, 4], h: 3, kind: 'brick' }]);
  const review = reviewOf([reviewRow('c1'), reviewRow('c2'), reviewRow('c3')]);
  const locations = locationsOf([
    locationRow('c1', {
      status: 'multi-view',
      colorVerdict: 'mismatch',
      independentViews: 2,
      observations: [observationOf('c1', 'v1', { coverage: 0.9, colorVerdict: 'mismatch' })],
      evidence: locEvidence({ observations: 1, usableObservations: 1, independentGroups: 2, mismatchGroups: 2 }),
    }),
    locationRow('c2', {
      status: 'multi-view',
      colorVerdict: 'conflict',
      independentViews: 2,
      observations: [observationOf('c2', 'v2', { coverage: 0.9, colorVerdict: 'consistent' })],
      evidence: locEvidence({ observations: 1, usableObservations: 1, independentGroups: 2, conflictGroups: 1, consistentGroups: 1 }),
    }),
    locationRow('c3', {
      status: 'single-view',
      colorVerdict: 'consistent',
      independentViews: 1,
      observations: [observationOf('c3', 'v3', { coverage: 0.2, colorVerdict: 'consistent' })],
      evidence: locEvidence({ observations: 1, usableObservations: 1, independentGroups: 1, consistentGroups: 1 }),
    }),
  ]);

  const plan = planCorrections(model, catalog, { review, locations, contexts: [] });
  assert.equal(plan.ok, true);

  const c1 = targetOf(plan, 'c1');
  assert.equal(c1.selected, true);
  assert.equal(c1.selectionType, 'color-mismatch');
  assert.ok(c1.signals.some((signal) => signal.code === 'color-mismatch'));
  assert.ok(!c1.signals.some((signal) => signal.code === 'low-coverage'));
  assert.ok(c1.reasons.some((line) => line.includes('颜色不一致')));

  const c2 = targetOf(plan, 'c2');
  assert.equal(c2.selected, true);
  assert.equal(c2.selectionType, 'uncertain');
  assert.ok(c2.signals.some((signal) => signal.code === 'color-conflict'));
  assert.ok(!c2.signals.some((signal) => signal.code === 'low-coverage'));
  assert.ok(c2.reasons.some((line) => line.includes('颜色证据互相冲突')));

  const c3 = targetOf(plan, 'c3');
  assert.equal(c3.selected, false);
  assert.equal(c3.excluded.code, 'no-signal');
  assert.equal(c3.location.lowCoverageObservations, 1);
  assert.ok(c3.signals.some((signal) => signal.code === 'low-coverage'));
  assert.ok(!c3.signals.some((signal) => signal.code === 'color-conflict' || signal.code === 'color-mismatch'));
  assert.ok(c3.reasons.some((line) => line.includes('低覆盖') && line.includes('与颜色冲突不同')));
  assert.equal(plan.requests.some((req) => req.partId === 'c3'), false);

  assert.deepEqual(plan.requests.map((req) => req.partId), ['c1', 'c2']);
});

test('plan: locks (model lists, module/mechanism/anchor members, dependencies, confirmed, observation lock, inputLocked) block requests even with strong signals and even when explicit', () => {
  const ids = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10', 'l11'];
  const parts = ids.map((id) => modelPart(id, '3001', {
    status: id === 'l7' ? 'confirmed' : 'inferred',
    ...(id === 'l2' ? { locked: true } : {}),
    ...(id === 'l11' ? {} : {}),
  }));
  // l11 depends on l6 (dependency protection)
  parts.find((part) => part.id === 'l11').snap = { on: 'l6' };
  const model = modelOf(parts, {
    lockedIds: ['l1'],
    modules: [{ id: 'wing', parts: ['l3'] }],
    mechanisms: [{ id: 'hinge', parts: ['l4'] }],
    protectedPartIds: ['l5'],
    restSupports: [{ parts: ['l10'] }],
  });
  const catalog = catalogOf([{ partId: '3001', size: [2, 4], h: 3, kind: 'brick' }]);

  const scene = makeScene({ photoId: 'ph1', w: 20, h: 12, az: 0, el: 0 });
  scene.paint('l1', 0, 0, 10, 4, { fg: true });
  scene.paint('l1', 5, 0, 10, 4, { fg: false }); // l1 has silhouette excess but is locked
  const reviewRows = ids.map((id) => {
    if (id === 'l8') {
      return reviewRow(id, '3001', {
        effectiveLocked: true,
        lockReason: 'user-confirmed 真值锁 lock-1',
        visibleEvidence: { usableViewCount: 1, independentViewCount: 1, photoIds: ['d1'] },
        conflictReasons: [{ code: 'region-contradiction', kind: 'explicit-region', photoIds: ['d1'] }],
      });
    }
    if (id === 'l11') {
      return reviewRow(id, '3001', {
        visibleEvidence: { usableViewCount: 1, independentViewCount: 1, photoIds: ['d1'] },
        conflictReasons: [{ code: 'region-contradiction', kind: 'explicit-region', photoIds: ['d1'] }],
      });
    }
    return reviewRow(id, '3001', {
      visibleEvidence: { usableViewCount: 1, independentViewCount: 1, photoIds: ['d1'] },
      conflictReasons: [{ code: 'region-contradiction', kind: 'explicit-region', photoIds: ['d1'] }],
    });
  });
  const review = reviewOf(reviewRows);
  const locations = locationsOf(ids.map((id) => locationRow(id, {
    status: 'single-view',
    colorVerdict: 'consistent',
    independentViews: 1,
    observations: [observationOf(id, 'ph1', { coverage: 0.9 })],
    evidence: locEvidence({ observations: 1, usableObservations: 1, independentGroups: 1, consistentGroups: 1 }),
    inputLocked: id === 'l9',
  })));

  const plan = planCorrections(model, catalog, { review, locations, contexts: [scene.context()] });
  assert.equal(plan.ok, true);

  const lockedIds = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10'];
  for (const id of lockedIds) {
    const target = targetOf(plan, id);
    assert.equal(target.locked, true, `${id} must be locked`);
    assert.equal(target.selected, false, `${id} must never be selected`);
    assert.equal(target.excluded.code, 'locked', `${id} exclusion must be locked`);
    assert.equal(plan.requests.some((req) => req.partId === id), false, `${id} must never be requested`);
  }
  assert.ok(targetOf(plan, 'l1').lockReasons.some((line) => line.includes('lockedIds')) || targetOf(plan, 'l1').lockReasons.length > 0);
  assert.ok(targetOf(plan, 'l8').lockReasons.some((line) => line.includes('真值锁')));
  assert.ok(targetOf(plan, 'l9').lockReasons.some((line) => line.includes('inputLocked')));

  const l11 = targetOf(plan, 'l11');
  assert.equal(l11.locked, false);
  assert.equal(l11.selected, true);
  assert.deepEqual(plan.requests, [{ partId: 'l11', candidates: [] }]);

  // 显式指定已锁定实例也不得请求
  const explicitLocked = planCorrections(model, catalog, { review, locations, contexts: [scene.context()], partId: 'l1' });
  assert.equal(explicitLocked.ok, true);
  assert.equal(explicitLocked.targets.length, 1);
  assert.equal(explicitLocked.targets[0].locked, true);
  assert.equal(explicitLocked.targets[0].selected, false);
  assert.equal(explicitLocked.targets[0].excluded.code, 'locked');
  assert.deepEqual(explicitLocked.requests, []);
});

test('plan: explicit partId can test a visible healthy target; alternatives are design-only hypotheses; misuse and unknown selectors are errors', () => {
  const model = modelOf([modelPart('p1'), modelPart('p2')]);
  const catalog = catalogOf([
    { partId: '3001', size: [2, 4], h: 3, kind: 'brick' },
    { partId: '3005', size: [2, 6], h: 3, kind: 'brick' },
    { partId: '3006', size: [2, 4], h: 2, kind: 'brick' },
  ]);
  const review = reviewOf([
    reviewRow('p1', '3001', { visibleEvidence: { usableViewCount: 1, independentViewCount: 1, photoIds: ['d1'] } }),
    reviewRow('p2', '3001', {}),
  ]);
  const locations = locationsOf([
    locationRow('p1', {
      status: 'single-view',
      colorVerdict: 'consistent',
      independentViews: 1,
      observations: [observationOf('p1', 'ph1', { coverage: 0.9 })],
      evidence: locEvidence({ observations: 1, usableObservations: 1, independentGroups: 1, consistentGroups: 1 }),
    }),
    locationRow('p2', {}),
  ]);

  // 1) unknown partId
  const unknown = planCorrections(model, catalog, { review, locations, partId: 'nope' });
  assert.equal(unknown.ok, false);
  assert.ok(codes(unknown.errors).includes('part-id-unknown'));
  assert.deepEqual(unknown.targets, []);
  assert.deepEqual(unknown.requests, []);

  // 2) alternatives without partId
  const noPart = planCorrections(model, catalog, { review, locations, alternatives: ['3005'] });
  assert.equal(noPart.ok, false);
  assert.ok(codes(noPart.errors).includes('alternatives-require-part-id'));

  // 3) alternatives with unknown catalog design
  const unknownAlt = planCorrections(model, catalog, { review, locations, partId: 'p1', alternatives: ['9999'] });
  assert.equal(unknownAlt.ok, false);
  assert.ok(codes(unknownAlt.errors).includes('alternative-unknown'));

  // 4) explicit healthy target + alternatives (duplicate + current design ignored)
  const explicit = planCorrections(model, catalog, { review, locations, partId: 'p1', alternatives: ['3005', '3005', '3001'] });
  assert.equal(explicit.ok, true);
  assert.ok(codes(explicit.warnings).includes('alternative-equals-current'));
  assert.equal(explicit.targets.length, 1);
  const p1 = explicit.targets[0];
  assert.equal(p1.selected, true);
  assert.equal(p1.selectionType, 'explicit');
  assert.equal(p1.locked, false);
  assert.deepEqual(p1.candidates.map((cand) => cand.part), ['3005']);
  const alt = p1.candidates[0];
  assert.equal(alt.class, 'explicit-alternative');
  assert.equal(alt.hypothesis, true);
  assert.equal(alt.observed, false);
  assert.equal(alt.sources[0], 'explicit-alternative');
  assert.ok(alt.provenance[0].reason.includes('不是证据'));
  assert.deepEqual(explicit.requests, [{ partId: 'p1', candidates: ['3005'] }]);
  assert.ok(p1.reasons.some((line) => line.includes('显式 partId 指定')));

  // 5) explicit healthy target without alternatives → pose variation only (empty candidates)
  const poseOnly = planCorrections(model, catalog, { review, locations, partId: 'p1' });
  assert.equal(poseOnly.ok, true);
  assert.equal(poseOnly.targets.length, 1);
  assert.equal(poseOnly.targets[0].selected, true);
  assert.equal(poseOnly.targets[0].selectionType, 'explicit');
  assert.deepEqual(poseOnly.requests, [{ partId: 'p1', candidates: [] }]);

  // 6) explicit unobserved target → never requested
  const hidden = planCorrections(model, catalog, { review, locations, partId: 'p2' });
  assert.equal(hidden.ok, true);
  assert.equal(hidden.targets.length, 1);
  assert.equal(hidden.targets[0].selected, false);
  assert.equal(hidden.targets[0].excluded.code, 'unobserved');
  assert.deepEqual(hidden.requests, []);

  // 7) explicit alternatives overflow (max 8)
  const manyDefs = Array.from({ length: 10 }, (_, i) => ({ partId: `40${i}0`, size: [2, 4], h: 3, kind: 'brick' }));
  const bigCatalog = catalogOf([{ partId: '3001', size: [2, 4], h: 3, kind: 'brick' }, ...manyDefs]);
  const manyAlts = manyDefs.map((def) => def.partId);
  const overflow = planCorrections(model, bigCatalog, { review, locations, partId: 'p1', alternatives: manyAlts });
  assert.equal(overflow.ok, true);
  assert.deepEqual(overflow.requests[0].candidates.length, CORRECTION_PLAN_THRESHOLDS.maxCandidatesPerRequest);
  assert.ok(codes(overflow.warnings).includes('candidates-truncated'));
  assert.equal(overflow.stats.candidatesTruncated, 2);
  assert.equal(overflow.targets[0].candidatesTruncated, 2);
  assert.equal(overflow.targets[0].candidates[0].observed, false);
});

test('plan: review candidates select credible alternates; same-size geometric-only stays a label; overbroad and comparisonOnly photo evidence never manufactures support', () => {
  const model = modelOf([modelPart('r1'), modelPart('r2'), modelPart('r3'), modelPart('r4')]);
  const catalog = catalogOf([
    { partId: '3001', size: [2, 4], h: 3, kind: 'brick' },
    { partId: '3005', size: [2, 4], h: 3, kind: 'brick' },
    { partId: '3006', size: [2, 4], h: 3, kind: 'brick' },
    { partId: '3007', size: [2, 4], h: 3, kind: 'brick' },
    { partId: '3008', size: [2, 4], h: 3, kind: 'brick' },
  ]);
  const review = reviewOf([
    reviewRow('r1', '3001', {
      candidates: [reviewCandidate('3005', 'visual-linked', [{ source: 'visual-linked', reason: '两独立视角一致', photoIds: ['D1', 'D2'], viewGroupIds: ['sha:d1', 'sha:d2'] }])],
    }),
    reviewRow('r2', '3001', {
      candidates: [reviewCandidate('3006', 'geometric-only', [{ source: 'same-size-hidden', reason: '同尺寸几何候选', sizeKey: '2x4h3', connectorScore: 4 }])],
    }),
    reviewRow('r3', '3001', {
      candidates: [reviewCandidate('3007', 'visual-linked', [{ source: 'visual-linked', reason: '组照引用', photoIds: ['G1'] }])],
    }),
    reviewRow('r4', '3001', {
      candidates: [reviewCandidate('3008', 'visual-linked', [{ source: 'visual-linked', reason: '仅对照', photoIds: ['C1'] }])],
    }),
  ], {
    photos: [
      { photoId: 'D1', overbroad: { flagged: false }, visibleEvidence: { comparisonOnlyParts: [] } },
      { photoId: 'D2', overbroad: { flagged: false }, visibleEvidence: { comparisonOnlyParts: [] } },
      { photoId: 'G1', overbroad: { flagged: true }, visibleEvidence: { comparisonOnlyParts: [] } },
      { photoId: 'C1', overbroad: { flagged: false }, visibleEvidence: { comparisonOnlyParts: ['3008'] } },
    ],
  });
  const usableLoc = (partId) => locationRow(partId, {
    status: 'single-view',
    colorVerdict: 'consistent',
    independentViews: 1,
    observations: [observationOf(partId, 'ph1', { coverage: 0.9 })],
    evidence: locEvidence({ observations: 1, usableObservations: 1, independentGroups: 1, consistentGroups: 1 }),
  });
  const locations = locationsOf([usableLoc('r1'), usableLoc('r2'), usableLoc('r3'), usableLoc('r4')]);

  const plan = planCorrections(model, catalog, { review, locations, contexts: [] });
  assert.equal(plan.ok, true);

  const r1 = targetOf(plan, 'r1');
  assert.equal(r1.selected, true);
  assert.equal(r1.selectionType, 'candidate');
  assert.equal(r1.candidates.length, 1);
  assert.equal(r1.candidates[0].part, '3005');
  assert.equal(r1.candidates[0].class, 'visual-linked');
  assert.equal(r1.candidates[0].hypothesis, true);
  assert.equal(r1.candidates[0].observed, false);
  assert.deepEqual(r1.candidates[0].provenance[0].photoIds, ['D1', 'D2']);
  assert.deepEqual(plan.requests, [{ partId: 'r1', candidates: ['3005'] }]);

  const r2 = targetOf(plan, 'r2');
  assert.equal(r2.selected, false);
  assert.equal(r2.excluded.code, 'no-signal');
  assert.equal(r2.candidates.length, 1);
  assert.equal(r2.candidates[0].part, '3006');
  assert.equal(r2.candidates[0].class, 'geometric-only');
  assert.equal(r2.candidates[0].hypothesis, true);
  assert.equal(r2.candidates[0].observed, false);

  const r3 = targetOf(plan, 'r3');
  assert.equal(r3.selected, false);
  assert.equal(r3.excluded.code, 'no-signal');
  assert.deepEqual(r3.candidates, []);

  const r4 = targetOf(plan, 'r4');
  assert.equal(r4.selected, false);
  assert.equal(r4.excluded.code, 'no-signal');
  assert.deepEqual(r4.candidates, []);
});

test('plan: repeated SHA contexts dedupe (no double support); uncertain registered rows are skipped, not trusted', () => {
  const sceneA = makeScene({ photoId: 'ph1', tag: 'shared-bytes', w: 20, h: 12, az: 0, el: 0 });
  sceneA.paint('p1', 0, 0, 10, 4, { fg: true });
  sceneA.paint('p1', 5, 0, 10, 4, { fg: false }); // 20 owned, 10 excess
  const sceneB = makeScene({ photoId: 'ph1-copy', tag: 'shared-bytes', w: 20, h: 12, az: 45, el: 0 });
  sceneB.paint('p1', 0, 0, 10, 4, { fg: true });
  sceneB.paint('p1', 5, 0, 10, 4, { fg: false });
  const uncertainScene = makeScene({ photoId: 'ph2', w: 20, h: 12, az: 90, el: 0, status: 'uncertain' });
  uncertainScene.paint('p1', 0, 0, 10, 4, { fg: false }); // would look huge if trusted

  const model = modelOf([modelPart('p1')]);
  const catalog = catalogOf([{ partId: '3001', size: [2, 4], h: 3, kind: 'brick' }]);
  const review = reviewOf([reviewRow('p1')]);
  const locations = locationsOf([locationRow('p1')]);

  const plan = planCorrections(model, catalog, {
    review,
    locations,
    contexts: [sceneA.context(), sceneB.context(), uncertainScene.context()],
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.stats.contexts.provided, 3);
  assert.equal(plan.stats.contexts.registered, 2);
  assert.equal(plan.stats.contexts.unique, 1);
  assert.equal(plan.stats.contexts.duplicateSha, 1);
  assert.equal(plan.stats.contexts.skippedNonRegistered, 1);

  const p1 = targetOf(plan, 'p1');
  assert.equal(p1.silhouette.views.length, 1);
  assert.equal(p1.silhouette.views[0].photoId, 'ph1');
  assert.equal(p1.silhouette.views[0].ownerPixels, 40);
  assert.equal(p1.silhouette.views[0].insidePixels, 20);
  assert.equal(p1.silhouette.ownerPixels, 40);
  assert.equal(p1.silhouette.views[0].excessPixels, 20);
  assert.equal(p1.silhouette.excessPixels, 20);
  assert.equal(p1.silhouette.excessDirections, 1);

  const shuffled = planCorrections(model, catalog, {
    review,
    locations,
    contexts: [uncertainScene.context(), sceneB.context(), sceneA.context()],
  });
  assert.deepEqual(shuffled, plan);
});

test('plan: diversity across target types orders requests round-robin (silhouette > conflict > color-mismatch > candidate > uncertain > second silhouette)', () => {
  const model = modelOf([
    modelPart('s1'), modelPart('s2'), modelPart('c1'), modelPart('m1'), modelPart('k1'), modelPart('u1'),
  ]);
  const catalog = catalogOf([
    { partId: '3001', size: [2, 4], h: 3, kind: 'brick' },
    { partId: '3005', size: [2, 6], h: 3, kind: 'brick' },
  ]);
  const sceneA = makeScene({ photoId: 'va', w: 24, h: 12, az: 0, el: 0 });
  sceneA.paint('s1', 0, 0, 8, 4, { fg: true });
  sceneA.paint('s1', 4, 0, 8, 4, { fg: false }); // excess half
  sceneA.paint('s2', 12, 0, 20, 4, { fg: true });
  sceneA.paint('s2', 16, 0, 20, 4, { fg: false });
  const sceneB = makeScene({ photoId: 'vb', w: 24, h: 12, az: 90, el: 0 });
  sceneB.paint('s1', 0, 0, 8, 4, { fg: true });
  sceneB.paint('s1', 4, 0, 8, 4, { fg: false }); // s1 excess in two directions
  sceneB.paint('s2', 12, 0, 20, 4, { fg: true }); // s2 fully inside here → one direction

  const usableLoc = (partId, overrides = {}) => locationRow(partId, {
    status: 'single-view',
    colorVerdict: 'consistent',
    independentViews: 1,
    observations: [observationOf(partId, 'ph1', { coverage: 0.9 })],
    evidence: locEvidence({ observations: 1, usableObservations: 1, independentGroups: 1, consistentGroups: 1 }),
    ...overrides,
  });
  const review = reviewOf([
    reviewRow('s1'), reviewRow('s2'),
    reviewRow('c1', '3001', {
      visibleEvidence: { usableViewCount: 1, independentViewCount: 1, photoIds: ['d1'] },
      conflictReasons: [{ code: 'region-contradiction', kind: 'explicit-region', photoIds: ['d1'] }],
    }),
    reviewRow('m1'),
    reviewRow('k1', '3001', {
      candidates: [reviewCandidate('3005', 'visual-linked', [{ source: 'visual-linked', reason: '两视角一致', photoIds: ['D1', 'D2'] }])],
    }),
    reviewRow('u1', '3001', {
      status: 'uncertain',
      visibleEvidence: { usableViewCount: 1, independentViewCount: 1, photoIds: ['d1'] },
    }),
  ]);
  const locations = locationsOf([
    locationRow('s1'), locationRow('s2'),
    usableLoc('c1'),
    usableLoc('m1', {
      status: 'multi-view',
      colorVerdict: 'mismatch',
      independentViews: 2,
      observations: [observationOf('m1', 'ph1', { coverage: 0.9, colorVerdict: 'mismatch' })],
      evidence: locEvidence({ observations: 1, usableObservations: 1, independentGroups: 2, mismatchGroups: 2 }),
    }),
    usableLoc('k1'),
    usableLoc('u1'),
  ]);

  const plan = planCorrections(model, catalog, { review, locations, contexts: [sceneA.context(), sceneB.context()] });
  assert.equal(plan.ok, true);
  assert.equal(targetOf(plan, 's1').silhouette.excessDirections, 2);
  assert.equal(targetOf(plan, 's2').silhouette.excessDirections, 1);
  assert.deepEqual(plan.requests.map((req) => req.partId), ['s1', 'c1', 'm1', 'k1', 'u1', 's2']);
  assert.equal(targetOf(plan, 'k1').selectionType, 'candidate');
  assert.equal(targetOf(plan, 'm1').selectionType, 'color-mismatch');
  assert.equal(targetOf(plan, 'u1').selectionType, 'uncertain');
  assert.equal(targetOf(plan, 'c1').selectionType, 'conflict');
});

test('plan: candidate overflow truncates to 8 with explicit accounting', () => {
  const defs = Array.from({ length: 10 }, (_, i) => ({ partId: `50${i}0`, size: [2, 4], h: 3, kind: 'brick' }));
  const catalog = catalogOf([{ partId: '3001', size: [2, 4], h: 3, kind: 'brick' }, ...defs]);
  const model = modelOf([modelPart('p1')]);
  const review = reviewOf([reviewRow('p1', '3001', {
    visibleEvidence: { usableViewCount: 1, independentViewCount: 1, photoIds: ['d1'] },
    conflictReasons: [{ code: 'region-contradiction', kind: 'explicit-region', photoIds: ['d1'] }],
    candidates: defs.map((def, i) => reviewCandidate(def.partId, 'visual-linked', [{ source: 'visual-linked', reason: `候选 ${i}`, photoIds: ['D1', 'D2'] }])),
  })]);
  const locations = locationsOf([locationRow('p1', {
    status: 'single-view',
    colorVerdict: 'consistent',
    independentViews: 1,
    observations: [observationOf('p1', 'ph1', { coverage: 0.9 })],
    evidence: locEvidence({ observations: 1, usableObservations: 1, independentGroups: 1, consistentGroups: 1 }),
  })]);

  const plan = planCorrections(model, catalog, { review, locations, contexts: [] });
  assert.equal(plan.ok, true);
  const p1 = targetOf(plan, 'p1');
  assert.equal(p1.selected, true);
  assert.equal(p1.candidatesCount, 10);
  assert.equal(p1.candidates.length, 10);
  assert.deepEqual(plan.requests[0].candidates, ['5000', '5010', '5020', '5030', '5040', '5050', '5060', '5070']);
  assert.equal(plan.requests[0].candidates.length, 8);
  assert.equal(p1.candidatesTruncated, 2);
  assert.equal(plan.stats.candidatesTruncated, 2);
  assert.ok(codes(plan.warnings).includes('candidates-truncated'));
});

test('plan: adjacent-size catalogue alternatives only for clear size error, same family + connector class + verified dims, bounded', () => {
  const model = modelOf([modelPart('p1')]);
  const catalog = catalogOf([
    { partId: '3001', size: [2, 4], h: 3, kind: 'brick' },
    { partId: '3005', size: [2, 6], h: 3, kind: 'brick' },
    { partId: '3013', size: [2, 5], h: 3, kind: 'brick' },
    { partId: '3007', size: [2, 8], h: 3, kind: 'brick' },
    { partId: '3008', size: [1, 2], h: 3, kind: 'brick' },
    { partId: '3010', size: [2, 6], h: 1, kind: 'plate' },
    { partId: '3011', size: [2, 10], h: 3, kind: 'brick' },
    { partId: '3012', size: [2, 4], h: 9, kind: 'brick' },
  ]);
  const review = reviewOf([reviewRow('p1')]);
  const locations = locationsOf([locationRow('p1')]);

  // clear size error: 20 owned, 12 excess (ratio 0.6 ≥ 0.35 and ≥ 8 pixels)
  const big = makeScene({ photoId: 'ph1', w: 20, h: 12, az: 0, el: 0 });
  big.paint('p1', 0, 0, 10, 2, { fg: true }); // 20 owned inside
  big.paint('p1', 4, 0, 10, 2, { fg: false }); // 12 excess
  const planBig = planCorrections(model, catalog, { review, locations, contexts: [big.context()] });
  assert.equal(planBig.ok, true);
  const p1 = targetOf(planBig, 'p1');
  assert.equal(p1.silhouette.clearSizeError, true);
  assert.deepEqual(planBig.requests[0].candidates, ['3013', '3005']);
  for (const cand of p1.candidates) {
    assert.equal(cand.class, 'adjacent-size-catalog');
    assert.equal(cand.hypothesis, true);
    assert.equal(cand.observed, false);
    assert.equal(cand.sources[0], 'adjacent-size-catalog');
  }

  // small residual (not a clear size error): 20 owned, 4 excess → flagged silhouette but no adjacent alternatives
  const small = makeScene({ photoId: 'ph1', w: 20, h: 12, az: 0, el: 0 });
  small.paint('p1', 0, 0, 10, 2, { fg: true });
  small.paint('p1', 8, 0, 10, 2, { fg: false }); // 4 excess (ratio 0.2)
  const planSmall = planCorrections(model, catalog, { review, locations, contexts: [small.context()] });
  assert.equal(planSmall.ok, true);
  const p1small = targetOf(planSmall, 'p1');
  assert.equal(p1small.silhouette.clearSizeError, false);
  assert.equal(p1small.silhouette.excessPixels, 4);
  assert.equal(p1small.selected, true);
  assert.equal(p1small.selectionType, 'silhouette');
  assert.deepEqual(planSmall.requests, [{ partId: 'p1', candidates: [] }]);
  assert.ok(p1small.reasons.some((line) => line.includes('仅对原设计尝试姿态/位置变体')));
});

test('plan: untrusted/context-only evidence is excluded explicitly; hidden pieces never requested; missing status is explicit', () => {
  const model = modelOf([
    modelPart('u1', '3001', { status: undefined }),
    modelPart('u2', '3001', { status: 'inferred' }),
    modelPart('u3', '3001', { status: 'uncertain' }),
    modelPart('u4', '3001', { status: 'inferred' }),
  ]);
  // JSON.stringify removes undefined status; rebuild u1 without status key
  delete model.parts[0].status;
  const catalog = catalogOf([
    { partId: '3001', size: [2, 4], h: 3, kind: 'brick' },
    { partId: '3006', size: [2, 4], h: 3, kind: 'brick' },
  ]);
  const review = reviewOf([
    reviewRow('u1', '3001', {
      status: 'missing',
      linkedPhotoIds: ['G1'],
      conflictReasons: [{ code: 'overbroad-citation', kind: 'unknown', photoIds: ['G1'], msg: '组照引用' }],
    }),
    reviewRow('u2', '3001', {
      linkedPhotoIds: ['G2'],
      conflictReasons: [{ code: 'unknown-region', kind: 'unknown', photoIds: ['G2'], msg: '局部区域主动弃权' }],
      visibleEvidence: { usableViewCount: 1, independentViewCount: 1, photoIds: ['d2'] },
    }),
    reviewRow('u3', '3001', {
      status: 'uncertain',
      visibleEvidence: { status: 'single-view', evidenceKind: 'isolated-single-view', usableViewCount: 1, independentViewCount: 1, photoIds: ['d3'] },
    }),
    reviewRow('u4', '3001', {
      candidates: [reviewCandidate('3006', 'geometric-only', [{ source: 'same-size-hidden', reason: '同尺寸', sizeKey: '2x4h3', connectorScore: 4 }])],
    }),
  ]);
  const locations = locationsOf([
    locationRow('u1', { status: 'single-view', independentViews: 1, observations: [observationOf('u1', 'G1', { usable: false, ownerPixels: 0, coverage: 0, blockers: ['overbroad'] })], evidence: locEvidence({ observations: 1, blockedObservations: 1, unknownGroups: 1 }) }),
    locationRow('u2', {
      status: 'single-view',
      colorVerdict: 'consistent',
      independentViews: 1,
      observations: [observationOf('u2', 'ph1', { coverage: 0.9 })],
      evidence: locEvidence({ observations: 1, usableObservations: 1, independentGroups: 1, consistentGroups: 1 }),
    }),
    locationRow('u3', {}),
    locationRow('u4', {}),
  ]);

  const plan = planCorrections(model, catalog, { review, locations, contexts: [] });
  assert.equal(plan.ok, true);

  const u1 = targetOf(plan, 'u1');
  assert.equal(u1.status, 'missing');
  assert.equal(u1.locked, false);
  assert.equal(u1.selected, false);
  assert.equal(u1.excluded.code, 'untrusted-evidence');
  assert.ok(u1.signals.some((signal) => signal.code === 'untrusted-evidence'));

  const u2 = targetOf(plan, 'u2');
  assert.equal(u2.selected, true);
  assert.equal(u2.selectionType, 'uncertain');
  assert.ok(u2.signals.some((signal) => signal.code === 'unknown-region'));

  const u3 = targetOf(plan, 'u3');
  assert.equal(u3.selected, true);
  assert.equal(u3.selectionType, 'uncertain');
  assert.ok(u3.signals.some((signal) => signal.code === 'status-uncertain'));

  const u4 = targetOf(plan, 'u4');
  assert.equal(u4.selected, false);
  assert.equal(u4.excluded.code, 'unobserved');
  assert.equal(u4.candidates.length, 1);
  assert.equal(u4.candidates[0].class, 'geometric-only');
  assert.equal(u4.candidates[0].hypothesis, true);

  assert.deepEqual(plan.requests.map((req) => req.partId), ['u2', 'u3']);
  assert.deepEqual(plan.requests.map((req) => req.candidates), [[], []]);
});

test('plan: rejects malformed inputs and mismatched rows; absent contexts warn only', () => {
  const model = modelOf([modelPart('p1'), modelPart('p2')]);
  const catalog = catalogOf([{ partId: '3001', size: [2, 4], h: 3, kind: 'brick' }]);
  const goodReview = reviewOf([reviewRow('p1'), reviewRow('p2')]);
  const goodLocations = locationsOf([locationRow('p1'), locationRow('p2')]);

  // review missing row
  const missingRow = planCorrections(model, catalog, {
    review: reviewOf([reviewRow('p1')]),
    locations: goodLocations,
  });
  assert.equal(missingRow.ok, false);
  assert.ok(codes(missingRow.errors).includes('review-row-missing'));
  assert.deepEqual(missingRow.targets, []);
  assert.deepEqual(missingRow.requests, []);

  // review duplicate + unknown rows
  const dup = planCorrections(model, catalog, {
    review: reviewOf([reviewRow('p1'), reviewRow('p1'), reviewRow('p2'), reviewRow('ghost')]),
    locations: goodLocations,
  });
  assert.equal(dup.ok, false);
  assert.ok(codes(dup.errors).includes('review-row-duplicate'));
  assert.ok(codes(dup.errors).includes('review-row-unknown'));

  // review/locations ok=false
  const badReview = planCorrections(model, catalog, {
    review: { ...goodReview, ok: false },
    locations: goodLocations,
  });
  assert.equal(badReview.ok, false);
  assert.ok(codes(badReview.errors).includes('review-not-ok'));
  const badLoc = planCorrections(model, catalog, {
    review: goodReview,
    locations: { ...goodLocations, ok: false },
  });
  assert.equal(badLoc.ok, false);
  assert.ok(codes(badLoc.errors).includes('locations-not-ok'));

  // locations mismatched observation partId + duplicate/missing rows
  const mismatchObs = planCorrections(model, catalog, {
    review: goodReview,
    locations: locationsOf([
      locationRow('p1', { observations: [observationOf('p2', 'ph1')] }),
      locationRow('p2'),
    ]),
  });
  assert.equal(mismatchObs.ok, false);
  assert.ok(codes(mismatchObs.errors).includes('location-observation-mismatch'));

  const locMissing = planCorrections(model, catalog, {
    review: goodReview,
    locations: locationsOf([locationRow('p1')]),
  });
  assert.equal(locMissing.ok, false);
  assert.ok(codes(locMissing.errors).includes('location-row-missing'));

  // model/catalog errors
  const dupModel = planCorrections(modelOf([modelPart('p1'), modelPart('p1')]), catalog, { review: goodReview, locations: goodLocations });
  assert.equal(dupModel.ok, false);
  assert.ok(codes(dupModel.errors).includes('model-part-duplicate'));

  const badDesign = planCorrections(modelOf([{ id: 'p1' }]), catalog, { review: goodReview, locations: goodLocations });
  assert.equal(badDesign.ok, false);
  assert.ok(codes(badDesign.errors).includes('model-part-design-invalid'));

  const emptyCatalog = planCorrections(model, catalogOf([]), { review: goodReview, locations: goodLocations });
  assert.equal(emptyCatalog.ok, false);
  assert.ok(codes(emptyCatalog.errors).includes('catalog-empty'));

  // contexts: non-array, mismatch, invalid mask/owners
  const badContexts = planCorrections(model, catalog, { review: goodReview, locations: goodLocations, contexts: 'nope' });
  assert.equal(badContexts.ok, false);
  assert.ok(codes(badContexts.errors).includes('contexts-invalid'));

  const scene = makeScene({ photoId: 'ph1', w: 8, h: 8 });
  const badSha = { frame: { ...scene.frame }, registration: { ...scene.registration, sha256: shaOf('other') } };
  const mismatch = planCorrections(model, catalog, { review: goodReview, locations: goodLocations, contexts: [badSha] });
  assert.equal(mismatch.ok, false);
  assert.ok(codes(mismatch.errors).includes('context-mismatch'));

  const badMask = makeScene({ photoId: 'ph2', w: 8, h: 8 });
  badMask.frame.mask = new Uint8Array(5);
  const maskRes = planCorrections(model, catalog, { review: goodReview, locations: goodLocations, contexts: [badMask.context()] });
  assert.equal(maskRes.ok, false);
  assert.ok(codes(maskRes.errors).includes('context-mask-invalid'));

  const badOwners = makeScene({ photoId: 'ph3', w: 8, h: 8 });
  badOwners.registration.owners = new Int32Array(3);
  const ownersRes = planCorrections(model, catalog, { review: goodReview, locations: goodLocations, contexts: [badOwners.context()] });
  assert.equal(ownersRes.ok, false);
  assert.ok(codes(ownersRes.errors).includes('context-owners-invalid'));

  // absent contexts: warning only, ok true
  const absent = planCorrections(model, catalog, { review: goodReview, locations: goodLocations });
  assert.equal(absent.ok, true);
  assert.ok(codes(absent.warnings).includes('contexts-absent'));
  assert.equal(absent.stats.contexts.provided, 0);
});

// ═════════════════════════════════════════════════════════════════════════
// rankCorrections
// ═════════════════════════════════════════════════════════════════════════

test('rank: unique feasible multi-view improved winner becomes review-candidate; placement vs replacement; locked and unselected abstain', () => {
  const plan = makeRankPlan();
  const physical = physicalOf([
    trialOf('t-move', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]) }),
    trialOf('t-replace', 'p1', 'replace', 'feasible', { after: poseOf('3002', [0, 0, 0]) }),
  ]);
  const visual = visualOf([
    comparisonOf('t-move', 'p1', 'improved', {
      views: [compView('v1', 'support', { gainedPixels: 8 }), compView('v2', 'support', { gainedPixels: 4 }), compView('v3', 'neutral')],
    }),
    comparisonOf('t-replace', 'p1', 'inconclusive', { views: [compView('v1', 'neutral'), compView('v2', 'neutral')] }),
  ]);

  const before = clone({ plan, physical, visual });
  deepFreeze(clone(before));
  const result = rankCorrections(plan, physical, visual);
  const again = rankCorrections(plan, physical, visual);

  assert.deepEqual(result, again);
  assertDeterministicJson(result);
  assert.deepEqual(plan, before.plan, 'plan must not be mutated');
  assert.deepEqual(physical, before.physical);
  assert.deepEqual(visual, before.visual);

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);

  const d1 = decisionOf(result, 'p1');
  assert.equal(d1.status, 'review-candidate');
  assert.equal(d1.trialId, 't-move');
  assert.equal(d1.trialKind, 'move');
  assert.equal(d1.supportViews, 2);
  assert.equal(d1.regressViews, 0);
  assert.equal(d1.netPixels, 12);
  assert.deepEqual(d1.photoIds, ['v1', 'v2']);
  assert.equal(d1.identityAccepted, false);
  assert.ok(d1.reasons.some((line) => line.includes('identityAccepted=false')));
  assert.ok(d1.reasons.some((line) => line.includes('独立方向视角')));

  const d2 = decisionOf(result, 'p2');
  assert.equal(d2.status, 'locked');
  assert.equal(d2.trialId, null);
  assert.equal(d2.identityAccepted, false);

  const d3 = decisionOf(result, 'p3');
  assert.equal(d3.status, 'insufficient');
  assert.equal(d3.trialId, null);
  assert.ok(d3.reasons.some((line) => line.includes('未发出校正请求')));

  const reviewAction = result.actions.find((action) => action.code === 'correction-review-candidate');
  assert.equal(reviewAction.partId, 'p1');
  assert.equal(reviewAction.trialId, 't-move');
  assert.deepEqual(reviewAction.photoIds, ['v1', 'v2']);
  assert.match(reviewAction.msg, /建议人工复核/);
  assert.match(reviewAction.msg, /不自动改模型/);
  assert.ok(actionCodes(result).includes('correction-locked-skip'));
  assert.ok(actionCodes(result).includes('correction-insufficient-retake'));
  for (const action of result.actions) {
    assert.equal(typeof action.code, 'string');
    assert.equal(typeof action.msg, 'string');
    assert.equal(typeof action.partId, 'string');
  }

  assert.deepEqual(result.stats.decisionsByStatus, { 'review-candidate': 1, locked: 1, insufficient: 1 });
  assert.equal(result.stats.thresholds.minSupportViews, CORRECTION_RANK_THRESHOLDS.minSupportViews);
  assert.equal(CORRECTION_PLAN_THRESHOLDS.minExcessPixels, 4);
  assert.equal(result.stats.trials.total, 2);
  assert.equal(result.stats.trials.feasible, 2);
  assert.deepEqual(result.stats.trials.kinds, { move: 1, replace: 1 });
  assert.deepEqual(result.stats.comparisons, { total: 2, improved: 1, regressed: 0, inconclusive: 1 });
  assert.equal(result.identityAccepted, false);
});

test('rank: equal improved candidates (different projections, tie on metrics) abstain as ambiguous; strict dominance picks the winner; regressed alternative does not block the improved one', () => {
  const plan = makeRankPlan();

  // Tie: both improved with same supportViews/netPixels but different after poses & views → ambiguous
  const tiePhysical = physicalOf([
    trialOf('t-1', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]) }),
    trialOf('t-2', 'p1', 'rotate', 'feasible', { after: poseOf('3001', [1, 0, 0], { rot: 90 }) }),
  ]);
  const tieVisual = visualOf([
    comparisonOf('t-1', 'p1', 'improved', { views: [compView('v1', 'support', { gainedPixels: 6 }), compView('v2', 'support', { gainedPixels: 4 })] }),
    comparisonOf('t-2', 'p1', 'improved', { views: [compView('v1', 'support', { gainedPixels: 5 }), compView('v2', 'support', { gainedPixels: 5 })] }),
  ]);
  const tie = rankCorrections(plan, tiePhysical, tieVisual);
  assert.equal(tie.ok, true);
  const t1 = decisionOf(tie, 'p1');
  assert.equal(t1.status, 'ambiguous');
  assert.equal(t1.trialId, null);
  assert.deepEqual(t1.competingTrialIds, ['t-1', 't-2']);
  assert.ok(t1.reasons.some((line) => line.includes('不按输入顺序')));
  assert.ok(actionCodes(tie).includes('correction-ambiguous-review'));

  // Strict dominance: replace has more support views AND higher net gain → winner
  const domPhysical = physicalOf([
    trialOf('t-move', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]) }),
    trialOf('t-replace', 'p1', 'replace', 'feasible', { after: poseOf('3002', [0, 0, 0]) }),
  ]);
  const domVisual = visualOf([
    comparisonOf('t-move', 'p1', 'improved', { views: [compView('v1', 'support', { gainedPixels: 6 }), compView('v2', 'support', { gainedPixels: 6 })] }),
    comparisonOf('t-replace', 'p1', 'improved', {
      views: [
        compView('v1', 'support', { gainedPixels: 7 }),
        compView('v2', 'support', { gainedPixels: 5 }),
        compView('v4', 'support', { gainedPixels: 2 }),
      ],
    }),
  ]);
  const dom = rankCorrections(plan, domPhysical, domVisual);
  assert.equal(dom.ok, true);
  const ddom = decisionOf(dom, 'p1');
  assert.equal(ddom.status, 'review-candidate');
  assert.equal(ddom.trialId, 't-replace');
  assert.equal(ddom.trialKind, 'replace');
  assert.equal(ddom.supportViews, 3);
  assert.equal(ddom.netPixels, 14);

  // Improved move + regressed replace → improved move wins (regressed is a different proposal, not an opposing view regression)
  const regPhysical = physicalOf([
    trialOf('t-move', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]) }),
    trialOf('t-replace', 'p1', 'replace', 'feasible', { after: poseOf('3002', [0, 0, 0]) }),
  ]);
  const regVisual = visualOf([
    comparisonOf('t-move', 'p1', 'improved', { views: [compView('v1', 'support', { gainedPixels: 8 }), compView('v2', 'support', { gainedPixels: 4 })] }),
    comparisonOf('t-replace', 'p1', 'regressed', { views: [compView('v1', 'regression', { lostPixels: 5 })] }),
  ]);
  const reg = rankCorrections(plan, regPhysical, regVisual);
  assert.equal(reg.ok, true);
  assert.equal(decisionOf(reg, 'p1').status, 'review-candidate');
  assert.equal(decisionOf(reg, 'p1').trialId, 't-move');
});

test('rank: zero budget / no trials / no feasible / no improvement never produce a candidate', () => {
  const plan = makeRankPlan();

  // zero budget: evaluated=0, trials=[]
  const zero = rankCorrections(plan, physicalOf([], { evaluated: 0 }), visualOf([]));
  assert.equal(zero.ok, true);
  assert.equal(zero.stats.zeroBudget, true);
  const zeroD = decisionOf(zero, 'p1');
  assert.equal(zeroD.status, 'insufficient');
  assert.equal(zeroD.trialId, null);
  assert.ok(zeroD.reasons.some((line) => line.includes('零预算')));
  assert.equal(zero.decisions.some((decision) => decision.status === 'review-candidate'), false);
  assert.ok(actionCodes(zero).includes('correction-insufficient-retake'));

  // all rejected → insufficient, not keep
  const rejected = rankCorrections(plan, physicalOf([trialOf('t-r', 'p1', 'move', 'rejected')]), visualOf([]));
  assert.equal(rejected.ok, true);
  const rejD = decisionOf(rejected, 'p1');
  assert.equal(rejD.status, 'insufficient');
  assert.ok(rejD.reasons.some((line) => line.includes('rejected=1')));
  assert.ok(rejD.reasons.some((line) => line.includes('feasible=0')));

  // unverified only → insufficient
  const unverified = rankCorrections(plan, physicalOf([trialOf('t-u', 'p1', 'rotate', 'unverified')]), visualOf([]));
  assert.equal(unverified.ok, true);
  assert.equal(decisionOf(unverified, 'p1').status, 'insufficient');

  // feasible + inconclusive → keep
  const keepPhysics = physicalOf([trialOf('t-i', 'p1', 'move', 'feasible')]);
  const keepVisual = visualOf([
    comparisonOf('t-i', 'p1', 'inconclusive', { views: [compView('v1', 'neutral'), compView('v2', 'unusable')] }),
  ]);
  const keep = rankCorrections(plan, keepPhysics, keepVisual);
  assert.equal(keep.ok, true);
  const keepD = decisionOf(keep, 'p1');
  assert.equal(keepD.status, 'keep');
  assert.equal(keepD.trialId, null);
  assert.ok(keepD.reasons.some((line) => line.includes('improved=0')));
  assert.ok(!actionCodes(keep).includes('correction-review-candidate'));

  // feasible + regressed → keep
  const regVisual = visualOf([
    comparisonOf('t-i', 'p1', 'regressed', { views: [compView('v1', 'regression', { lostPixels: 5 })] }),
  ]);
  const reg = rankCorrections(plan, keepPhysics, regVisual);
  assert.equal(reg.ok, true);
  assert.equal(decisionOf(reg, 'p1').status, 'keep');
  assert.ok(actionCodes(reg).includes('correction-insufficient-retake')); // p3 still insufficient
});

test('rank: same-projection duplicate trials cannot win (identical after pose or identical comparison evidence)', () => {
  const plan = makeRankPlan();

  // identical after pose + identical evidence → ambiguous, never a review-candidate
  const samePose = physicalOf([
    trialOf('t-a', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 2]) }),
    trialOf('t-b', 'p1', 'combined', 'feasible', { after: poseOf('3001', [0, 0, 2]) }),
  ]);
  const viewsA = [compView('v1', 'support', { gainedPixels: 6 }), compView('v2', 'support', { gainedPixels: 4 })];
  const sameVisual = visualOf([
    comparisonOf('t-a', 'p1', 'improved', { views: viewsA }),
    comparisonOf('t-b', 'p1', 'improved', { views: viewsA.map((view) => ({ ...view })) }),
  ]);
  const same = rankCorrections(plan, samePose, sameVisual);
  assert.equal(same.ok, true);
  const sameD = decisionOf(same, 'p1');
  assert.equal(sameD.status, 'ambiguous');
  assert.equal(sameD.trialId, null);
  assert.deepEqual(sameD.competingTrialIds, ['t-a', 't-b']);
  assert.ok(sameD.reasons.some((line) => line.includes('同投影')));
  assert.equal(same.decisions.some((decision) => decision.status === 'review-candidate'), false);

  // identical after pose, one improved + one inconclusive → same-projection contradiction → ambiguous
  const mixedVisual = visualOf([
    comparisonOf('t-a', 'p1', 'improved', { views: viewsA }),
    comparisonOf('t-b', 'p1', 'inconclusive', { views: [compView('v1', 'neutral'), compView('v2', 'neutral')] }),
  ]);
  const mixed = rankCorrections(plan, samePose, mixedVisual);
  assert.equal(mixed.ok, true);
  const mixedD = decisionOf(mixed, 'p1');
  assert.equal(mixedD.status, 'ambiguous');
  assert.equal(mixedD.trialId, null);
  assert.ok(mixedD.reasons.some((line) => line.includes('同投影')));

  // distinct after pose + distinct evidence + strict dominance → winner
  const distinctPhysical = physicalOf([
    trialOf('t-a', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 2]) }),
    trialOf('t-b', 'p1', 'rotate', 'feasible', { after: poseOf('3001', [2, 0, 0], { rot: 90 }) }),
  ]);
  const distinctVisual = visualOf([
    comparisonOf('t-a', 'p1', 'improved', { views: [compView('v1', 'support', { gainedPixels: 9 }), compView('v2', 'support', { gainedPixels: 4 })] }),
    comparisonOf('t-b', 'p1', 'inconclusive', { views: [compView('v1', 'neutral'), compView('v2', 'neutral')] }),
  ]);
  const distinct = rankCorrections(plan, distinctPhysical, distinctVisual);
  assert.equal(distinct.ok, true);
  assert.equal(decisionOf(distinct, 'p1').status, 'review-candidate');
  assert.equal(decisionOf(distinct, 'p1').trialId, 't-a');
});

test('rank: deterministic under reordered inputs (targets, trials, comparisons, comparison views)', () => {
  const plan = makeRankPlan();
  const physical = physicalOf([
    trialOf('t-1', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]) }),
    trialOf('t-2', 'p1', 'move', 'rejected'),
  ]);
  const c1 = comparisonOf('t-1', 'p1', 'improved', {
    views: [compView('v1', 'support', { gainedPixels: 8 }), compView('v2', 'support', { gainedPixels: 4 }), compView('v3', 'neutral')],
  });
  const visual = visualOf([c1]);

  const base = rankCorrections(plan, physical, visual);
  assert.equal(base.ok, true);
  assert.equal(decisionOf(base, 'p1').status, 'review-candidate');

  const planShuffled = {
    ...plan,
    targets: [...plan.targets].reverse(),
    requests: [...plan.requests].reverse(),
  };
  const physicalShuffled = {
    ...physical,
    trials: [...physical.trials].reverse(),
  };
  const visualShuffled = {
    ...visual,
    comparisons: [{ ...c1, views: [...c1.views].reverse() }],
  };
  const shuffled = rankCorrections(planShuffled, physicalShuffled, visualShuffled);
  assert.deepEqual(shuffled, base);
});

test('rank: rejects incomplete / contradictory visual stage and mismatched joins (fail closed)', () => {
  const plan = makeRankPlan();
  const feasible = trialOf('t-1', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]) });
  const goodViews = [compView('v1', 'support', { gainedPixels: 8 }), compView('v2', 'support', { gainedPixels: 4 })];
  const goodComp = comparisonOf('t-1', 'p1', 'improved', { views: goodViews });
  const basePhysical = physicalOf([feasible]);

  const expectError = (result, code) => {
    assert.equal(result.ok, false, `expected ok=false for ${code}`);
    assert.ok(codes(result.errors).includes(code), `expected error ${code}, got ${JSON.stringify(codes(result.errors))}`);
    assert.deepEqual(result.decisions, []);
    assert.deepEqual(result.actions, []);
  };

  // missing comparison for a feasible trial
  expectError(rankCorrections(plan, basePhysical, visualOf([])), 'comparison-missing');

  // comparison for a missing trial / non-feasible trial / wrong part
  expectError(rankCorrections(plan, physicalOf([trialOf('t-r', 'p1', 'move', 'rejected')]), visualOf([comparisonOf('t-r', 'p1', 'improved', { views: goodViews })])), 'comparison-non-feasible');
  expectError(rankCorrections(plan, basePhysical, visualOf([goodComp, comparisonOf('ghost', 'p1', 'inconclusive', { views: [] })])), 'comparison-orphan');
  expectError(rankCorrections(plan, basePhysical, visualOf([{ ...goodComp, partId: 'p2' }])), 'comparison-part-mismatch');
  expectError(rankCorrections(plan, basePhysical, visualOf([goodComp, { ...goodComp }])), 'comparison-duplicate');

  // improved that contradicts its own counts / views / shas
  expectError(rankCorrections(plan, basePhysical, visualOf([{ ...goodComp, supportViews: 1 }])), 'comparison-contradictory');
  expectError(rankCorrections(plan, basePhysical, visualOf([{ ...goodComp, regressViews: 1 }])), 'comparison-contradictory');
  expectError(rankCorrections(plan, basePhysical, visualOf([{ ...goodComp, netPixels: 0 }])), 'comparison-contradictory');
  expectError(rankCorrections(plan, basePhysical, visualOf([comparisonOf('t-1', 'p1', 'improved', { views: [compView('v1', 'support', { gainedPixels: 8 }), compView('v1', 'support', { gainedPixels: 4 })] })])), 'comparison-contradictory');
  // duplicate SHA support views cannot establish multi-view improvement
  const dupShaViews = [compView('v1', 'support', { gainedPixels: 8 }), compView('v2', 'support', { gainedPixels: 4, sha256: shaOf('v1') })];
  expectError(rankCorrections(plan, basePhysical, visualOf([comparisonOf('t-1', 'p1', 'improved', { views: dupShaViews })])), 'comparison-contradictory');
  // views support count mismatch
  expectError(rankCorrections(plan, basePhysical, visualOf([comparisonOf('t-1', 'p1', 'improved', { views: [compView('v1', 'support', { gainedPixels: 8 }), compView('v2', 'neutral')], supportViews: 2 })])), 'comparison-contradictory');
  // invalid view row
  expectError(rankCorrections(plan, basePhysical, visualOf([{ ...goodComp, views: [{ photoId: 'v1', sha256: 'bad', verdict: 'support', beforeError: 1, afterError: 0, gainedPixels: 1, lostPixels: 0 }] }])), 'comparison-view-invalid');

  // visual / physical stage failures
  expectError(rankCorrections(plan, basePhysical, { ...visualOf([goodComp]), ok: false }), 'visual-not-ok');
  expectError(rankCorrections(plan, { ...basePhysical, ok: false }, visualOf([goodComp])), 'physical-not-ok');
  expectError(rankCorrections(plan, basePhysical, { ...visualOf([goodComp]), comparisons: 'nope' }), 'visual-invalid');

  // physical count / stats contradictions
  expectError(rankCorrections(plan, physicalOf([trialOf('t-x', 'p1', 'move', 'feasible')], { evaluated: 0 }), visualOf([comparisonOf('t-x', 'p1', 'inconclusive', { views: [compView('v1', 'neutral')] })])), 'physical-count-mismatch');
  expectError(rankCorrections(plan, physicalOf([trialOf('t-x', 'p1', 'move', 'rejected')], { evaluated: 2 }), visualOf([])), 'physical-count-mismatch');
  // stats.evaluated counts only executed trials: unverified/abstain rows may exist without being counted
  const partial = rankCorrections(plan, physicalOf([
    trialOf('t-1', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]) }),
    trialOf('t-2', 'p1', 'rotate', 'unverified'),
  ], { evaluated: 1, truncated: 3 }), visualOf([comparisonOf('t-1', 'p1', 'inconclusive', { views: [compView('v1', 'neutral')] })]));
  assert.equal(partial.ok, true);
  assert.equal(partial.stats.truncated, true);
  assert.equal(partial.stats.trials.unverified, 1);
  assert.equal(decisionOf(partial, 'p1').status, 'keep');

  // plan problems: duplicate targets, unselected trial, unknown part, unrequested part, ok=false
  expectError(rankCorrections({ ...plan, ok: false }, basePhysical, visualOf([goodComp])), 'plan-not-ok');
  expectError(rankCorrections({ ...plan, targets: [...plan.targets, plan.targets[0]] }, basePhysical, visualOf([goodComp])), 'plan-target-duplicate');
  expectError(rankCorrections({ ...plan, requests: [] }, basePhysical, visualOf([goodComp])), 'plan-request-missing');
  expectError(rankCorrections({ ...plan, requests: [...plan.requests, { partId: 'p3', candidates: [] }] }, basePhysical, visualOf([goodComp])), 'plan-request-unselected');
  expectError(rankCorrections(plan, physicalOf([trialOf('t-1', 'p3', 'move', 'feasible')]), visualOf([])), 'trial-unrequested');
  expectError(rankCorrections(plan, physicalOf([trialOf('t-1', 'ghost', 'move', 'feasible')]), visualOf([])), 'trial-part-unknown');
  expectError(rankCorrections(plan, physicalOf([feasible, feasible]), visualOf([goodComp])), 'trial-duplicate-id');
  expectError(rankCorrections(plan, physicalOf([trialOf('t-1', 'p1', 'teleport', 'feasible')]), visualOf([])), 'trial-kind-invalid');
  expectError(rankCorrections(plan, physicalOf([trialOf('t-1', 'p1', 'move', 'maybe')]), visualOf([])), 'trial-status-invalid');

  // plan request candidate problems
  expectError(rankCorrections({ ...plan, requests: [{ partId: 'p1', candidates: ['3001'] }] }, basePhysical, visualOf([goodComp])), 'plan-request-candidate-current');
  expectError(rankCorrections({ ...plan, requests: [{ partId: 'p1', candidates: ['3005', '3005'] }] }, basePhysical, visualOf([goodComp])), 'plan-request-candidate-duplicate');
  expectError(rankCorrections({ ...plan, requests: [{ partId: 'p1', candidates: Array.from({ length: 9 }, (_, i) => `60${i}0`) }] }, basePhysical, visualOf([goodComp])), 'plan-request-candidates-overflow');
});

test('rank: plan with no requests ranks to locked/insufficient only (zero budget, zero trials, ok=true)', () => {
  const plan = makeRankPlan();
  const noRequests = { ...plan, requests: [], targets: plan.targets.map((target) => ({ ...target, selected: false, selectionType: null, excluded: target.locked ? { code: 'locked', msg: '已锁定' } : { code: 'unobserved', msg: '不可见' } })) };
  const result = rankCorrections(noRequests, physicalOf([], { evaluated: 0 }), visualOf([]));
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.stats.requested, 0);
  assert.equal(result.stats.zeroBudget, true);
  assert.equal(decisionOf(result, 'p1').status, 'insufficient');
  assert.equal(decisionOf(result, 'p2').status, 'locked');
  assert.equal(decisionOf(result, 'p3').status, 'insufficient');
  assert.equal(result.decisions.some((decision) => decision.status === 'review-candidate'), false);
  assert.ok(actionCodes(result).includes('correction-insufficient-retake'));
  assert.ok(actionCodes(result).includes('correction-locked-skip'));
});

test('rank: identity claims are never accepted; trial identityAccepted=true only warns', () => {
  const plan = makeRankPlan();
  const physical = physicalOf([
    trialOf('t-1', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]), extra: { identityAccepted: true } }),
  ]);
  const visual = visualOf([
    comparisonOf('t-1', 'p1', 'inconclusive', { views: [compView('v1', 'neutral')] }),
  ]);
  const result = rankCorrections(plan, physical, visual);
  assert.equal(result.ok, true);
  assert.ok(codes(result.warnings).includes('identity-claim-ignored'));
  for (const decision of result.decisions) assert.equal(decision.identityAccepted, false);
  assert.equal(result.identityAccepted, false);
});

// ═════════════════════════════════════════════════════════════════════════
// Follow-up: B grouped comparison semantics, A-aligned structure locks,
// adjacent catalogue credibility / geometry gates
// ═════════════════════════════════════════════════════════════════════════

/** B `comparison.views[]` cleanViews shape with independenceGroup + pose + clipped. */
function groupedView(photoId, verdict, independenceGroup, overrides = {}) {
  const gained = overrides.gainedPixels ?? (verdict === 'support' ? 6 : 0);
  const lost = overrides.lostPixels ?? (verdict === 'regression' ? 5 : 0);
  return {
    photoId,
    sha256: overrides.sha256 ?? shaOf(photoId),
    kind: 'exterior',
    independenceGroup,
    pose: overrides.pose ?? { az: 0, el: 0, roll: 0 },
    beforeError: overrides.beforeError ?? 20,
    afterError: overrides.afterError ?? 20 - gained + lost,
    gainedPixels: gained,
    lostPixels: lost,
    netPixels: gained - lost,
    changedPixels: gained + lost,
    uncertaintyPixels: 0,
    clipped: overrides.clipped ?? false,
    verdict,
    reasons: overrides.reasons ?? [],
  };
}

/** B `Comparison` aggregate shape (group-aware counts, with optional spoof overrides). */
function groupedComparison(trialId, partId, verdict, views, overrides = {}) {
  const rawSupportViews = views.filter((view) => view.verdict === 'support').length;
  const rawRegressViews = views.filter((view) => view.verdict === 'regression').length;
  const groups = new Map();
  let usable = 0;
  for (const view of views) {
    if (view.independenceGroup === null || view.independenceGroup === undefined) continue;
    usable += 1;
    if (!groups.has(view.independenceGroup)) groups.set(view.independenceGroup, []);
    groups.get(view.independenceGroup).push(view);
  }
  let supportViews = 0;
  let regressViews = 0;
  for (const members of groups.values()) {
    if (members.some((m) => m.verdict === 'regression')) regressViews += 1;
    else if (members.some((m) => m.verdict === 'support')) supportViews += 1;
  }
  const netPixels = overrides.netPixels ?? (verdict === 'improved' ? 12 : verdict === 'regressed' ? -6 : 0);
  return {
    trialId,
    partId,
    verdict,
    supportViews: overrides.supportViews ?? supportViews,
    regressViews: overrides.regressViews ?? regressViews,
    rawSupportViews: overrides.rawSupportViews ?? rawSupportViews,
    rawRegressViews: overrides.rawRegressViews ?? rawRegressViews,
    independentViews: overrides.independentViews ?? groups.size,
    usableViews: overrides.usableViews ?? usable,
    unusableViews: overrides.unusableViews ?? (views.length - usable),
    clippedViews: overrides.clippedViews ?? views.filter((view) => view.clipped === true).length,
    beforeError: 30,
    afterError: 30 - netPixels,
    netPixels,
    changedPixels: 0,
    uncertaintyPixels: 0,
    identityAccepted: false,
    reasons: overrides.reasons ?? (verdict === 'improved' ? ['multi-view-geometric-gain'] : []),
    views,
  };
}

test('rank: genuine B grouped comparisons accepted — 3 supports in 2 groups improves; 2 supports in one group stays inconclusive; support+regression in one group regresses', () => {
  const plan = makeRankPlan();
  const trial = trialOf('t-1', 'p1', 'move', 'feasible');

  // (a) 3 support rows across 2 independence groups (two near-coincident shots share group 1) → improved
  const viewsA = [
    groupedView('v1', 'support', 1, { pose: { az: 0, el: 0, roll: 0 }, gainedPixels: 8 }),
    groupedView('v2', 'support', 1, { pose: { az: 5, el: 0, roll: 0 }, gainedPixels: 4 }),
    groupedView('v3', 'support', 2, { pose: { az: 180, el: 0, roll: 0 }, gainedPixels: 6 }),
  ];
  const compA = groupedComparison('t-1', 'p1', 'improved', viewsA);
  assert.equal(compA.supportViews, 2);
  assert.equal(compA.rawSupportViews, 3);
  const a = rankCorrections(plan, physicalOf([trial]), visualOf([compA]));
  assert.equal(a.ok, true, JSON.stringify(a.errors));
  const dA = decisionOf(a, 'p1');
  assert.equal(dA.status, 'review-candidate');
  assert.equal(dA.trialId, 't-1');
  assert.equal(dA.supportViews, 2);
  // support photo list: one representative photo per independence group (not both near-duplicates)
  assert.deepEqual(dA.photoIds, ['v1', 'v3']);
  assert.ok(dA.reasons.some((line) => line.includes('独立方向视角')));
  assert.ok(dA.reasons.some((line) => line.includes('按 independenceGroup 归并') && line.includes('原始 support 行 3 个')));
  const actionA = a.actions.find((action) => action.code === 'correction-review-candidate');
  assert.deepEqual(actionA.photoIds, ['v1', 'v3']);

  // (b1) 2 supports in ONE near-coincident group → B verdict inconclusive, raw 2 vs grouped 1 (previously a false contradiction)
  const viewsB = [
    groupedView('b1', 'support', 1, { pose: { az: 0, el: 0, roll: 0 }, gainedPixels: 8 }),
    groupedView('b2', 'support', 1, { pose: { az: 5, el: 0, roll: 0 }, gainedPixels: 6 }),
  ];
  const compB = groupedComparison('t-1', 'p1', 'inconclusive', viewsB, { netPixels: 10, reasons: ['insufficient-independent-views'] });
  assert.equal(compB.supportViews, 1);
  assert.equal(compB.rawSupportViews, 2);
  const b1 = rankCorrections(plan, physicalOf([trial]), visualOf([compB]));
  assert.equal(b1.ok, true, JSON.stringify(b1.errors));
  assert.equal(decisionOf(b1, 'p1').status, 'keep');

  // (b2) duplicate SHA at opposite declared directions collapses into one group → inconclusive accepted, not double-counted
  const sharedSha = shaOf('same-photo-bytes');
  const viewsB2 = [
    groupedView('d1', 'support', 1, { sha256: sharedSha, pose: { az: 0, el: 0, roll: 0 }, gainedPixels: 8 }),
    groupedView('d2', 'support', 1, { sha256: sharedSha, pose: { az: 180, el: 0, roll: 0 }, gainedPixels: 8 }),
  ];
  const compB2 = groupedComparison('t-1', 'p1', 'inconclusive', viewsB2, { netPixels: 8, reasons: ['duplicate-or-coincident-views-collapsed'] });
  const b2 = rankCorrections(plan, physicalOf([trial]), visualOf([compB2]));
  assert.equal(b2.ok, true, JSON.stringify(b2.errors));
  assert.equal(decisionOf(b2, 'p1').status, 'keep');

  // (c) support + regression inside the SAME group → regression takes precedence; the other group's support still counts 1
  const viewsC = [
    groupedView('c1', 'support', 1, { pose: { az: 0, el: 0, roll: 0 }, gainedPixels: 8 }),
    groupedView('c2', 'regression', 1, { pose: { az: 5, el: 0, roll: 0 }, lostPixels: 9 }),
    groupedView('c3', 'support', 2, { pose: { az: 180, el: 0, roll: 0 }, gainedPixels: 6 }),
  ];
  const compC = groupedComparison('t-1', 'p1', 'regressed', viewsC, { netPixels: -6, reasons: ['view-regression'] });
  assert.equal(compC.regressViews, 1);
  assert.equal(compC.supportViews, 1);
  assert.equal(compC.rawRegressViews, 1);
  const c = rankCorrections(plan, physicalOf([trial]), visualOf([compC]));
  assert.equal(c.ok, true, JSON.stringify(c.errors));
  const dC = decisionOf(c, 'p1');
  assert.equal(dC.status, 'keep');
  assert.ok(dC.reasons.some((line) => line.includes('regressed=1')));
});

test('rank: grouped comparison spoofs rejected — inflated support count, duplicate direction/SHA, regressions, clipped or inconsistent aggregates', () => {
  const plan = makeRankPlan();
  const basePhysical = physicalOf([trialOf('t-1', 'p1', 'move', 'feasible')]);
  const expectContradiction = (visual, label) => {
    const res = rankCorrections(plan, basePhysical, visual);
    assert.equal(res.ok, false, `${label}: expected ok=false`);
    assert.ok(codes(res.errors).includes('comparison-contradictory'), `${label}: ${JSON.stringify(codes(res.errors))}`);
    assert.deepEqual(res.decisions, []);
    assert.deepEqual(res.actions, []);
  };

  // spoofed: two support rows in ONE group claimed as supportViews=2 + improved
  const oneGroup = [
    groupedView('s1', 'support', 1, { pose: { az: 0, el: 0, roll: 0 }, gainedPixels: 8 }),
    groupedView('s2', 'support', 1, { pose: { az: 5, el: 0, roll: 0 }, gainedPixels: 6 }),
  ];
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', oneGroup, { supportViews: 2 })]), 'spoofed support count');

  // two genuine support groups, but aggregate fields spoofed
  const twoGroups = [
    groupedView('g1', 'support', 1, { pose: { az: 0, el: 0, roll: 0 }, gainedPixels: 8 }),
    groupedView('g2', 'support', 2, { pose: { az: 180, el: 0, roll: 0 }, gainedPixels: 6 }),
  ];
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', twoGroups, { supportViews: 3 })]), 'supportViews too high');
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', twoGroups, { rawSupportViews: 3 })]), 'rawSupportViews spoof');
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', twoGroups, { independentViews: 3 })]), 'independentViews spoof');
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', twoGroups, { usableViews: 3 })]), 'usableViews spoof');
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', twoGroups, { unusableViews: 1 })]), 'unusableViews spoof');

  // duplicate direction: az 0 vs az 10 are 10° apart on the unit sphere → cannot be two independent support groups
  const nearDir = [
    groupedView('n1', 'support', 1, { pose: { az: 0, el: 0, roll: 0 }, gainedPixels: 8 }),
    groupedView('n2', 'support', 2, { pose: { az: 10, el: 0, roll: 0 }, gainedPixels: 6 }),
  ];
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', nearDir)]), 'duplicate direction');

  // wrap-around duplicate direction: 355° vs 5° = 10°
  const wrapDir = [
    groupedView('w1', 'support', 1, { pose: { az: 355, el: 0, roll: 0 }, gainedPixels: 8 }),
    groupedView('w2', 'support', 2, { pose: { az: 5, el: 0, roll: 0 }, gainedPixels: 6 }),
  ];
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', wrapDir)]), 'wrap duplicate direction');

  // pole collapse: az 0 vs az 180 at el 88 are ~4° apart in 3D
  const poleDir = [
    groupedView('p1v', 'support', 1, { pose: { az: 0, el: 88, roll: 0 }, gainedPixels: 8 }),
    groupedView('p2v', 'support', 2, { pose: { az: 180, el: 88, roll: 0 }, gainedPixels: 6 }),
  ];
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', poleDir)]), 'pole duplicate direction');

  // duplicate SHA split across two claimed groups
  const sharedSha = shaOf('same-bytes');
  const dupSha = [
    groupedView('h1', 'support', 1, { sha256: sharedSha, pose: { az: 0, el: 0, roll: 0 }, gainedPixels: 8 }),
    groupedView('h2', 'support', 2, { sha256: sharedSha, pose: { az: 180, el: 0, roll: 0 }, gainedPixels: 6 }),
  ];
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', dupSha)]), 'duplicate sha across groups');

  // claimed improvement with a regression row elsewhere
  const withRegress = [
    groupedView('r1', 'support', 1, { pose: { az: 0, el: 0, roll: 0 }, gainedPixels: 8 }),
    groupedView('r2', 'support', 2, { pose: { az: 180, el: 0, roll: 0 }, gainedPixels: 6 }),
    groupedView('r3', 'regression', 3, { pose: { az: 90, el: 0, roll: 0 }, lostPixels: 9 }),
  ];
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', withRegress, { regressViews: 0 })]), 'improvement with regression row');
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', twoGroups, { regressViews: 1 })]), 'improved claiming regressViews');

  // clipped support view or clippedViews aggregate
  const clipped = [
    groupedView('q1', 'support', 1, { pose: { az: 0, el: 0, roll: 0 }, gainedPixels: 8, clipped: true }),
    groupedView('q2', 'support', 2, { pose: { az: 180, el: 0, roll: 0 }, gainedPixels: 6 }),
  ];
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', clipped)]), 'clipped support view');
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', twoGroups, { clippedViews: 1 })]), 'clippedViews spoof');

  // fewer than 2 support groups cannot be improved
  const singleGroup = [groupedView('u1', 'support', 1, { pose: { az: 0, el: 0, roll: 0 }, gainedPixels: 8 })];
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', singleGroup)]), 'single support group');
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', twoGroups, { reasons: ['multi-view-geometric-gain', 'view-regression'] })]), 'forbidden reason');
  expectContradiction(visualOf([groupedComparison('t-1', 'p1', 'improved', twoGroups, { netPixels: 0 })]), 'improved with non-positive netPixels');

  // invalid independenceGroup type is a view-level error
  const badGroup = [
    { ...groupedView('z1', 'support', 1, { pose: { az: 0, el: 0, roll: 0 } }), independenceGroup: '1' },
    groupedView('z2', 'support', 2, { pose: { az: 180, el: 0, roll: 0 } }),
  ];
  const badRes = rankCorrections(plan, basePhysical, visualOf([groupedComparison('t-1', 'p1', 'improved', badGroup)]));
  assert.equal(badRes.ok, false);
  assert.ok(codes(badRes.errors).includes('comparison-view-invalid'), JSON.stringify(codes(badRes.errors)));
  assert.deepEqual(badRes.decisions, []);
});

test('rank: grouped comparison evidence still feeds same-projection tie detection and dominance', () => {
  const plan = makeRankPlan();
  const rowsBig = [
    groupedView('v1', 'support', 1, { pose: { az: 0, el: 0, roll: 0 }, gainedPixels: 8 }),
    groupedView('v2', 'support', 1, { pose: { az: 5, el: 0, roll: 0 }, gainedPixels: 4 }),
    groupedView('v3', 'support', 2, { pose: { az: 180, el: 0, roll: 0 }, gainedPixels: 6 }),
  ];
  const rowsSmall = [
    groupedView('v1', 'support', 1, { pose: { az: 0, el: 0, roll: 0 }, gainedPixels: 4 }),
    groupedView('v2', 'support', 1, { pose: { az: 5, el: 0, roll: 0 }, gainedPixels: 2 }),
    groupedView('v3', 'support', 2, { pose: { az: 180, el: 0, roll: 0 }, gainedPixels: 3 }),
  ];
  const trials = physicalOf([
    trialOf('t-a', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]) }),
    trialOf('t-b', 'p1', 'rotate', 'feasible', { after: poseOf('3001', [1, 0, 0], { rot: 90 }) }),
  ]);

  // identical grouped evidence → same-projection duplicate → ambiguous (never resolved by trialId order)
  const tie = rankCorrections(plan, trials, visualOf([
    groupedComparison('t-a', 'p1', 'improved', rowsBig),
    groupedComparison('t-b', 'p1', 'improved', rowsBig.map((view) => ({ ...view }))),
  ]));
  assert.equal(tie.ok, true, JSON.stringify(tie.errors));
  const dTie = decisionOf(tie, 'p1');
  assert.equal(dTie.status, 'ambiguous');
  assert.deepEqual(dTie.competingTrialIds, ['t-a', 't-b']);
  assert.ok(dTie.reasons.some((line) => line.includes('同投影')));

  // distinct grouped evidence + strict dominance on (supportViews, netPixels) → t-a wins
  const distinct = rankCorrections(plan, trials, visualOf([
    groupedComparison('t-a', 'p1', 'improved', rowsBig, { netPixels: 12 }),
    groupedComparison('t-b', 'p1', 'improved', rowsSmall, { netPixels: 9 }),
  ]));
  assert.equal(distinct.ok, true, JSON.stringify(distinct.errors));
  const dWin = decisionOf(distinct, 'p1');
  assert.equal(dWin.status, 'review-candidate');
  assert.equal(dWin.trialId, 't-a');
  assert.deepEqual(dWin.photoIds, ['v1', 'v3']);
});

test('plan: A-aligned structure locks block selection (subassembly module p.module, subassemblies parts/anchor, mount both ways, subassembly/subassemblyAnchor, illegalLinks, protected flags), ordinary p.module is not a lock', () => {
  const parts = [
    modelPart('sub-module-member', '3001', { module: 'wing-frame' }),
    modelPart('plain-module-member', '3001', { module: 'shell' }),
    modelPart('mount-child', '3001', { mount: 'mount-parent' }),
    modelPart('mount-parent', '3001'),
    modelPart('sub-field', '3001', { subassembly: 'wing' }),
    modelPart('anchor-child', '3001', { subassemblyAnchor: 'anchor-parent' }),
    modelPart('anchor-parent', '3001'),
    modelPart('sub-part-a', '3001'),
    modelPart('sub-anchor', '3001'),
    modelPart('illegal-a', '3001'),
    modelPart('illegal-b', '3001'),
    modelPart('protected-flag', '3001', { protected: true }),
    modelPart('confirmed-by', '3001', { confirmedBy: 'user-1' }),
    modelPart('root-moved', '3001', { at: [0, 0, 0], rootAt: [1, 0, 0] }),
    modelPart('healthy-a', '3001'),
  ];
  const model = modelOf(parts, {
    modules: [{ id: 'wing-frame', subassembly: true }, { id: 'shell' }],
    subassemblies: [{ id: 'sub-wing', parts: ['sub-part-a'], anchor: 'sub-anchor' }],
    illegalLinks: [{ a: 'illegal-a', b: 'illegal-b' }],
  });
  const catalog = catalogOf([{ partId: '3001', size: [4, 2], h: 3, kind: 'brick' }]);
  const review = reviewOf(parts.map((part) => reviewRow(part.id, '3001', {
    visibleEvidence: { status: 'single-view', evidenceKind: 'isolated-single-view', usableViewCount: 1, independentViewCount: 1, photoIds: ['d1'] },
    conflictReasons: [{ code: 'region-contradiction', kind: 'explicit-region', photoIds: ['d1'] }],
  })));
  const locations = locationsOf(parts.map((part) => locationRow(part.id, {
    status: 'single-view',
    colorVerdict: 'consistent',
    independentViews: 1,
    observations: [observationOf(part.id, 'ph1', { coverage: 0.9 })],
    evidence: locEvidence({ observations: 1, usableObservations: 1, independentGroups: 1, consistentGroups: 1 }),
  })));

  const plan = planCorrections(model, catalog, { review, locations, contexts: [] });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));

  const lockedIds = [
    'sub-module-member', 'mount-child', 'mount-parent', 'sub-field', 'anchor-child', 'anchor-parent',
    'sub-part-a', 'sub-anchor', 'illegal-a', 'illegal-b', 'protected-flag', 'confirmed-by', 'root-moved',
  ];
  for (const id of lockedIds) {
    const target = targetOf(plan, id);
    assert.equal(target.locked, true, `${id} must be locked`);
    assert.equal(target.selected, false, `${id} must not be selected`);
    assert.equal(target.excluded.code, 'locked');
    assert.equal(plan.requests.some((req) => req.partId === id), false);
  }
  const reasonsOf = (id) => targetOf(plan, id).lockReasons.join('；');
  assert.ok(reasonsOf('sub-module-member').includes('子组件模块 wing-frame'));
  assert.ok(reasonsOf('mount-child').includes('mount=mount-parent'));
  assert.ok(reasonsOf('mount-parent').includes('mount 父件依赖'));
  assert.ok(reasonsOf('sub-field').includes('subassembly=wing'));
  assert.ok(reasonsOf('anchor-child').includes('subassemblyAnchor'));
  assert.ok(reasonsOf('anchor-parent').includes('subassemblyAnchor'));
  assert.ok(reasonsOf('sub-part-a').includes('sub-wing'));
  assert.ok(reasonsOf('sub-anchor').includes('sub-wing'));
  assert.ok(reasonsOf('illegal-a').includes('illegalLinks'));
  assert.ok(reasonsOf('protected-flag').includes('protected:true'));
  assert.ok(reasonsOf('confirmed-by').includes('confirmedBy'));
  assert.ok(reasonsOf('root-moved').includes('rootAt'));

  // ordinary module membership via p.module is NOT an exclusion in A; C must not filter it either
  const plain = targetOf(plan, 'plain-module-member');
  assert.equal(plain.locked, false);
  assert.equal(plain.selected, true);
  assert.equal(plain.selectionType, 'conflict');
  const healthy = targetOf(plan, 'healthy-a');
  assert.equal(healthy.locked, false);
  assert.equal(healthy.selected, true);
  assert.deepEqual(plan.requests.map((req) => req.partId), ['healthy-a', 'plain-module-member']);
});

test('plan: adjacent catalogue candidates honour isTrialGeometrySupported, connector profile, credible curated definitions and family/category', () => {
  const model = modelOf([modelPart('p1')]);
  const catalog = catalogOf([
    { partId: '3001', size: [4, 2], h: 3, kind: 'brick', category: 'brick' },
    { partId: '3002', size: [3, 2], h: 3, kind: 'brick', category: 'brick' }, // credible 2x3 brick
    { partId: '3009', size: [6, 2], h: 3, kind: 'brick', category: 'brick' }, // credible 2x6 brick
    { partId: '3007', size: [8, 2], h: 3, kind: 'brick', category: 'brick' }, // too far (dim delta 4)
    { partId: '49668', size: [3, 2], h: 3, kind: 'brick', category: 'brick', studCells: [[0, 0], [1, 0]] }, // partial studs
    { partId: '61409b', size: [3, 2], h: 3, kind: 'brick', category: 'brick', needsManualBoxes: true }, // unsupported geometry
    { partId: '925', size: [3, 2], h: 3, kind: 'brick', category: 'brick', auto: true }, // auto-generated ext entry
    { partId: '2429c01', size: [4, 2], h: 3, kind: 'brick', category: 'hinge' }, // category mismatch (hinge)
    { partId: '3020', size: [4, 2], h: 3, kind: 'plate', category: 'plate' }, // kind mismatch
    { partId: '3999', size: [3, 2], h: 3, kind: 'brick', category: 'brick', occupies: false },
    { partId: '3998', size: [3, 2], h: 3, kind: 'brick', category: 'brick', offGrid: true },
  ]);
  const review = reviewOf([reviewRow('p1')]);
  const locations = locationsOf([locationRow('p1')]);
  const big = makeScene({ photoId: 'ph1', w: 20, h: 12, az: 0, el: 0 });
  big.paint('p1', 0, 0, 10, 2, { fg: true });
  big.paint('p1', 4, 0, 10, 2, { fg: false }); // 20 owned, 12 excess → clear size error

  const plan = planCorrections(model, catalog, { review, locations, contexts: [big.context()] });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const p1 = targetOf(plan, 'p1');
  assert.equal(p1.silhouette.clearSizeError, true);
  assert.deepEqual(plan.requests, [{ partId: 'p1', candidates: ['3002', '3009'] }]);
  assert.deepEqual(p1.candidates.map((cand) => cand.part), ['3002', '3009']);
  for (const cand of p1.candidates) {
    assert.equal(cand.hypothesis, true);
    assert.equal(cand.observed, false);
    assert.equal(cand.class, 'adjacent-size-catalog');
    assert.ok(cand.provenance[0].reason.includes('目录可信性'));
  }
  for (const skipped of ['3007', '49668', '61409b', '925', '2429c01', '3020', '3999', '3998']) {
    assert.ok(!p1.candidates.some((cand) => cand.part === skipped), `${skipped} must be filtered as unsupported/unrelated filler`);
  }

  // instance-level geometry gate: a target whose own pose/mount would make A abstain yields no adjacent candidates
  const posedModel = modelOf([modelPart('p1', '3001', { pose: { joint: 'a' } })]);
  const posed = planCorrections(posedModel, catalog, { review, locations, contexts: [big.context()], partId: 'p1' });
  assert.equal(posed.ok, true, JSON.stringify(posed.errors));
  assert.equal(posed.targets[0].selected, true);
  assert.deepEqual(posed.requests, [{ partId: 'p1', candidates: [] }]);
});

// ═════════════════════════════════════════════════════════════════════════
// Follow-up: strict-dominance winner selection (blocked duplicate top group
// must not be bypassed by an inferior unblocked singleton)
// ═════════════════════════════════════════════════════════════════════════

const dupViews = (gained) => [
  compView('v1', 'support', { gainedPixels: gained, beforeError: 4000, afterError: 4000 - gained }),
  compView('v2', 'support', { gainedPixels: gained, beforeError: 4000, afterError: 4000 - gained }),
];

test('rank: strong duplicate group + single inferior unblocked singleton abstains as ambiguous (no inferior recommendation, best duplicate IDs listed)', () => {
  const plan = makeRankPlan();
  // Three projection-equivalent improved trials (distinct after poses, identical comparison evidence → blocked duplicates),
  // plus one unblocked but strictly inferior replacement (net 806+806=1612 vs 1612+1612=3224).
  const physical = physicalOf([
    trialOf('d-1', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]) }),
    trialOf('d-2', 'p1', 'rotate', 'feasible', { after: poseOf('3001', [1, 0, 0], { rot: 90 }) }),
    trialOf('d-3', 'p1', 'combined', 'feasible', { after: poseOf('3001', [2, 0, 0]) }),
    trialOf('inf-1', 'p1', 'replace', 'feasible', { after: poseOf('3622', [0, 0, 0]) }),
  ]);
  const visual = visualOf([
    comparisonOf('d-1', 'p1', 'improved', { views: dupViews(1612) }),
    comparisonOf('d-2', 'p1', 'improved', { views: dupViews(1612) }),
    comparisonOf('d-3', 'p1', 'improved', { views: dupViews(1612) }),
    comparisonOf('inf-1', 'p1', 'improved', { views: dupViews(806) }),
  ]);

  const result = rankCorrections(plan, physical, visual);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const decision = decisionOf(result, 'p1');
  assert.equal(decision.status, 'ambiguous');
  assert.equal(decision.trialId, null);
  assert.deepEqual(decision.competingTrialIds, ['d-1', 'd-2', 'd-3']);
  assert.ok(decision.reasons.some((line) => line.includes('同投影')));
  assert.ok(decision.reasons.some((line) => line.includes('不得退而推荐更弱')));
  assert.ok(decision.reasons.some((line) => line.includes('最佳竞争试换：d-1、d-2、d-3')));
  assert.equal(decision.competingTrialIds.includes('inf-1'), false);
  assert.equal(result.decisions.some((item) => item.status === 'review-candidate'), false);

  const ambiguousAction = result.actions.find((action) => action.code === 'correction-ambiguous-review');
  assert.equal(ambiguousAction.partId, 'p1');
  assert.equal(ambiguousAction.trialId, undefined);
  assert.ok(!actionCodes(result).includes('correction-review-candidate'));
  assert.equal(result.actions.some((action) => action.trialId === 'inf-1'), false, 'inferior singleton must not be recommended');
});

test('rank: weaker duplicate group + one strict superior singleton still produces the proper winner', () => {
  const plan = makeRankPlan();
  const physical = physicalOf([
    trialOf('d-1', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]) }),
    trialOf('d-2', 'p1', 'rotate', 'feasible', { after: poseOf('3001', [1, 0, 0], { rot: 90 }) }),
    trialOf('sup-1', 'p1', 'combined', 'feasible', { after: poseOf('3001', [3, 0, 0]) }),
  ]);
  const visual = visualOf([
    comparisonOf('d-1', 'p1', 'improved', { views: dupViews(5) }), // net 10, support 2
    comparisonOf('d-2', 'p1', 'improved', { views: dupViews(5) }), // identical evidence → blocked duplicate group
    comparisonOf('sup-1', 'p1', 'improved', {
      views: [
        compView('w1', 'support', { gainedPixels: 7 }),
        compView('w2', 'support', { gainedPixels: 8 }),
        compView('w3', 'support', { gainedPixels: 5 }),
      ],
    }), // net 20, support 3 → strictly dominates both duplicates
  ]);

  const result = rankCorrections(plan, physical, visual);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const decision = decisionOf(result, 'p1');
  assert.equal(decision.status, 'review-candidate');
  assert.equal(decision.trialId, 'sup-1');
  assert.equal(decision.supportViews, 3);
  assert.equal(decision.netPixels, 20);
  assert.deepEqual(decision.photoIds, ['w1', 'w2', 'w3']);
  const action = result.actions.find((item) => item.code === 'correction-review-candidate');
  assert.equal(action.trialId, 'sup-1');
});

test('rank: incomparable and tied improved candidates abstain; order-invariance holds for both tie and duplicate-group cases', () => {
  const plan = makeRankPlan();

  // Incomparable: a has more support views (3 vs 2) but much lower net gain (10 vs 50) → neither dominates
  const incompPhysical = physicalOf([
    trialOf('a', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]) }),
    trialOf('b', 'p1', 'rotate', 'feasible', { after: poseOf('3001', [1, 0, 0], { rot: 90 }) }),
  ]);
  const incompVisual = visualOf([
    comparisonOf('a', 'p1', 'improved', {
      views: [
        compView('a1', 'support', { gainedPixels: 4 }),
        compView('a2', 'support', { gainedPixels: 3 }),
        compView('a3', 'support', { gainedPixels: 3 }),
      ],
    }),
    comparisonOf('b', 'p1', 'improved', {
      views: [
        compView('b1', 'support', { gainedPixels: 25, beforeError: 100, afterError: 75 }),
        compView('b2', 'support', { gainedPixels: 25, beforeError: 100, afterError: 75 }),
      ],
    }),
  ]);
  const incomp = rankCorrections(plan, incompPhysical, incompVisual);
  assert.equal(incomp.ok, true, JSON.stringify(incomp.errors));
  const dIncomp = decisionOf(incomp, 'p1');
  assert.equal(dIncomp.status, 'ambiguous');
  assert.equal(dIncomp.trialId, null);
  assert.deepEqual(dIncomp.competingTrialIds, ['a', 'b']);
  assert.ok(dIncomp.reasons.some((line) => line.includes('不可比较')));

  // Tie: equal support & net on distinct evidence → ambiguous, both are best competing IDs
  const tiePhysical = physicalOf([
    trialOf('c', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]) }),
    trialOf('d', 'p1', 'rotate', 'feasible', { after: poseOf('3001', [1, 0, 0], { rot: 90 }) }),
  ]);
  const tieVisual = visualOf([
    comparisonOf('c', 'p1', 'improved', {
      views: [compView('c1', 'support', { gainedPixels: 10 }), compView('c2', 'support', { gainedPixels: 10 })],
    }),
    comparisonOf('d', 'p1', 'improved', {
      views: [compView('d1', 'support', { gainedPixels: 15 }), compView('d2', 'support', { gainedPixels: 5 })],
    }),
  ]);
  const tie = rankCorrections(plan, tiePhysical, tieVisual);
  assert.equal(tie.ok, true, JSON.stringify(tie.errors));
  const dTie = decisionOf(tie, 'p1');
  assert.equal(dTie.status, 'ambiguous');
  assert.equal(dTie.trialId, null);
  assert.deepEqual(dTie.competingTrialIds, ['c', 'd']);

  // Order invariance: reversing trials/comparisons/views must not change the decision.
  const reversedTie = rankCorrections(
    plan,
    { ...tiePhysical, trials: [...tiePhysical.trials].reverse() },
    { ...tieVisual, comparisons: tieVisual.comparisons.map((comp) => ({ ...comp, views: [...comp.views].reverse() })).reverse() },
  );
  assert.deepEqual(reversedTie, tie);

  // Order invariance for the strong duplicate group + inferior singleton case.
  const dupPhysical = physicalOf([
    trialOf('d-1', 'p1', 'move', 'feasible', { after: poseOf('3001', [0, 0, 1]) }),
    trialOf('d-2', 'p1', 'rotate', 'feasible', { after: poseOf('3001', [1, 0, 0], { rot: 90 }) }),
    trialOf('inf-1', 'p1', 'replace', 'feasible', { after: poseOf('3622', [0, 0, 0]) }),
  ]);
  const dupVisual = visualOf([
    comparisonOf('d-1', 'p1', 'improved', { views: dupViews(1612) }),
    comparisonOf('d-2', 'p1', 'improved', { views: dupViews(1612) }),
    comparisonOf('inf-1', 'p1', 'improved', { views: dupViews(806) }),
  ]);
  const dupBase = rankCorrections(plan, dupPhysical, dupVisual);
  const dupReversed = rankCorrections(
    plan,
    { ...dupPhysical, trials: [...dupPhysical.trials].reverse() },
    { ...dupVisual, comparisons: [...dupVisual.comparisons].reverse() },
  );
  assert.deepEqual(dupReversed, dupBase);
  assert.equal(decisionOf(dupBase, 'p1').status, 'ambiguous');
});

test('rank: duplicate blocking with actually distinct trials — shared-after-pose improvement stays blocked (inferior singleton cannot bypass it), while a strictly superior unblocked trial still wins', () => {
  const plan = makeRankPlan();

  // (a) Improved trial A shares its after pose with a feasible inconclusive trial X (same projection,
  // contradictory verdict) → A is blocked as a same-projection duplicate. The unblocked but inferior
  // singleton inf-1 must NOT win; the best competing id is A.
  const blockedPhysical = physicalOf([
    trialOf('a-top', 'p1', 'move', 'feasible', { after: poseOf('3001', [2, 3, 0]) }),
    trialOf('x-same', 'p1', 'combined', 'feasible', { after: poseOf('3001', [2, 3, 0]) }),
    trialOf('inf-1', 'p1', 'replace', 'feasible', { after: poseOf('3622', [0, 0, 0]) }),
  ]);
  const blockedVisual = visualOf([
    comparisonOf('a-top', 'p1', 'improved', { views: dupViews(1612) }), // net 3224
    comparisonOf('x-same', 'p1', 'inconclusive', { views: [compView('v1', 'neutral'), compView('v2', 'neutral')] }),
    comparisonOf('inf-1', 'p1', 'improved', { views: dupViews(806) }), // net 1612, distinct evidence
  ]);
  const blocked = rankCorrections(plan, blockedPhysical, blockedVisual);
  assert.equal(blocked.ok, true, JSON.stringify(blocked.errors));
  const dBlocked = decisionOf(blocked, 'p1');
  assert.equal(dBlocked.status, 'ambiguous');
  assert.equal(dBlocked.trialId, null);
  assert.deepEqual(dBlocked.competingTrialIds, ['a-top']);
  assert.equal(blocked.actions.some((action) => action.trialId === 'inf-1'), false);
  assert.equal(blocked.decisions.some((item) => item.status === 'review-candidate'), false);

  // (b) A blocked duplicate group is weaker than one strictly superior unblocked trial → the superior one wins.
  const superiorPhysical = physicalOf([
    trialOf('a-top', 'p1', 'move', 'feasible', { after: poseOf('3001', [2, 3, 0]) }),
    trialOf('x-same', 'p1', 'combined', 'feasible', { after: poseOf('3001', [2, 3, 0]) }),
    trialOf('sup-1', 'p1', 'rotate', 'feasible', { after: poseOf('3001', [4, 0, 0], { rot: 90 }) }),
  ]);
  const superiorVisual = visualOf([
    comparisonOf('a-top', 'p1', 'improved', { views: dupViews(4) }), // net 8, blocked by shared after pose with x-same
    comparisonOf('x-same', 'p1', 'inconclusive', { views: [compView('v1', 'neutral'), compView('v2', 'neutral')] }),
    comparisonOf('sup-1', 'p1', 'improved', {
      views: [
        compView('s1', 'support', { gainedPixels: 8 }),
        compView('s2', 'support', { gainedPixels: 8 }),
        compView('s3', 'support', { gainedPixels: 4 }),
      ],
    }), // net 20, support 3 → strictly dominates a-top
  ]);
  const superior = rankCorrections(plan, superiorPhysical, superiorVisual);
  assert.equal(superior.ok, true, JSON.stringify(superior.errors));
  const dSup = decisionOf(superior, 'p1');
  assert.equal(dSup.status, 'review-candidate');
  assert.equal(dSup.trialId, 'sup-1');
  assert.equal(dSup.supportViews, 3);
  assert.equal(dSup.netPixels, 20);
});
