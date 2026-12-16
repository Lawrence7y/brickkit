/**
 * Phase 37 C regression tests: planGroupCorrections + rankGroupCorrections.
 *
 * Self-contained synthetic fixtures only; no out/ files, no real photos, no private data.
 * Sibling stages (Phase 34 review, Phase 35 locations/registered contexts, Phase 37 A group trials,
 * Phase 37 B group evidence) are represented by fresh contract-shaped stubs built in this file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  planGroupCorrections,
  rankGroupCorrections,
  GROUP_PLAN_THRESHOLDS,
} from '../src/core/repair/group-plan.js';
import { planCorrections } from '../src/core/repair/correction-plan.js';

// ───────────────────────────── helpers

const shaOf = (tag) => createHash('sha256').update(String(tag)).digest('hex');
const clone = (value) => JSON.parse(JSON.stringify(value));

function deepFreeze(value) {
  if (value && typeof value === 'object' && !ArrayBuffer.isView(value) && !Object.isFrozen(value)) {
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

function groupOf(result, groupId) {
  return result.groups.find((group) => group.groupId === groupId);
}

function decisionOf(result, groupId) {
  return result.decisions.find((decision) => decision.groupId === groupId);
}

// ── model / catalog

function modelOf(parts, extra = {}) {
  return { format: 'brickbuild', version: '0.2', parts, ...extra };
}

function modelPart(id, part = '3001', overrides = {}) {
  return { id, part, color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1, status: 'inferred', ...overrides };
}

function catalogOf(defs) {
  return { parts: Object.fromEntries(defs.map((def) => [def.partId, def])) };
}

/** 2x8 base brick (3007) + 2x4 brick (3001); geometry consistent with partConnectors. */
function baseCatalog(extra = []) {
  return catalogOf([
    { partId: '3007', size: [2, 8], h: 3, kind: 'brick' },
    { partId: '3001', size: [2, 4], h: 3, kind: 'brick' },
    ...extra,
  ]);
}

/** base 3007 at step 1 + snap-nested tower module {p1, p2}; p2 snaps on p1, p1 sits on base studs. */
function towerModel(extra = {}) {
  const parts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('p1', '3001', { at: [0, 3, 0], step: 2, module: 'tower' }),
    modelPart('p2', '3001', { at: [0, 6, 0], step: 2, module: 'tower', snap: { on: 'p1' } }),
  ];
  return modelOf(parts, { modules: [{ id: 'tower', parts: ['p1', 'p2'] }], ...extra });
}

// ── review (Phase 34 shape, lenient subset used by group planning)

function reviewFor(model, overrides = {}, extra = {}) {
  return {
    ok: true,
    errors: [],
    warnings: [],
    photos: [],
    stats: {},
    parts: model.parts.map((part) => ({
      partId: part.id,
      part: part.part,
      status: 'inferred',
      locked: false,
      confirmedLock: false,
      effectiveLocked: false,
      lockReason: null,
      visibleEvidence: { status: 'none', evidenceKind: 'none', usableViewCount: 0, independentViewCount: 0, photoIds: [] },
      linkedPhotoIds: [],
      conflictReasons: [],
      candidates: [],
      ...(overrides[part.id] || {}),
    })),
    ...extra,
  };
}

function locationsFor(model, overrides = {}) {
  return {
    ok: true,
    errors: [],
    warnings: [],
    parts: model.parts.map((part) => ({
      partId: part.id,
      part: part.part,
      inputLocked: false,
      observations: [],
      evidence: {},
      ...(overrides[part.id] || {}),
    })),
  };
}

// ── registered contexts (Phase 35 frame + registration shape)

function makeScene({ photoId, tag = photoId, w = 32, h = 24, az = 0, el = 0, status = 'registered' }) {
  const mask = new Uint8Array(w * h);
  const owners = new Int32Array(w * h).fill(-1);
  const ids = [];
  const indexByPart = new Map();
  const sha256 = shaOf(tag);
  const frame = { photoId, sha256, kind: 'exterior', w, h, mask, az, el, roll: 0 };
  const registration = {
    photoId,
    sha256,
    kind: 'exterior',
    w,
    h,
    status,
    pose: { az, el, roll: 0 },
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
    /** Paint an owned rectangle; fg=false means owned pixels fall outside the photo foreground mask (excess). */
    paint(partId, x0, y0, x1, y1, { fg = true } = {}) {
      const index = ownerIndex(partId);
      rect(x0, y0, x1, y1, (i) => {
        owners[i] = index;
        mask[i] = fg ? 1 : 0;
      });
    },
    /** Foreground mask only, no owner (-1) → attributable neighbouring-missing evidence. */
    paintMaskOnly(x0, y0, x1, y1) {
      rect(x0, y0, x1, y1, (i) => {
        mask[i] = 1;
      });
    },
    /** Tied depth -2: no owner. */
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

function snapshotScene(contexts) {
  return contexts.map((ctx) => ({
    owners: Int32Array.from(ctx.registration.owners),
    mask: Uint8Array.from(ctx.frame.mask),
    ids: ctx.registration.ids.slice(),
  }));
}

function assertScenesUnchanged(contexts, snapshot) {
  contexts.forEach((ctx, index) => {
    assert.deepEqual(ctx.registration.owners, snapshot[index].owners);
    assert.deepEqual(ctx.frame.mask, snapshot[index].mask);
    assert.deepEqual(ctx.registration.ids, snapshot[index].ids);
  });
}

/** Two registered views where base is fine and p1/p2 are excess (union residual). */
function towerExcessContexts() {
  const a = makeScene({ photoId: 'ph1', az: 0, el: 0, w: 24, h: 16 });
  a.paint('base', 2, 6, 18, 12, { fg: true });
  a.paint('p1', 4, 2, 12, 6, { fg: true });
  a.paint('p2', 4, 0, 12, 2, { fg: false });
  const b = makeScene({ photoId: 'ph2', az: 180, el: 5, w: 24, h: 16 });
  b.paint('base', 2, 6, 18, 12, { fg: true });
  b.paint('p1', 4, 2, 12, 6, { fg: true });
  b.paint('p2', 4, 0, 12, 2, { fg: false });
  return [a.context(), b.context()];
}

/** Two registered views where every painted part is inside the foreground mask (healthy silhouette). */
function towerHealthyContexts() {
  const a = makeScene({ photoId: 'ph3', az: 0, el: 0, w: 24, h: 16 });
  a.paint('base', 2, 6, 18, 12, { fg: true });
  a.paint('p1', 4, 2, 12, 6, { fg: true });
  a.paint('p2', 4, 0, 12, 2, { fg: true });
  return [a.context()];
}

// ── rank stage stubs (Phase 37 A GroupTrial, Phase 37 B GroupComparison)

function pose(part, at, extra = {}) {
  return { part, at, rot: 0, up: '+y', ...extra };
}

function changeOf(partId, part, beforeAt, afterAt) {
  return { partId, before: pose(part, beforeAt), after: pose(part, afterAt) };
}

function groupTrial(trialId, groupId, memberIds, changes, overrides = {}) {
  return {
    trialId,
    groupId,
    memberIds: memberIds.slice(),
    kind: overrides.kind ?? 'move',
    changes,
    anchor: overrides.anchor ?? { parentId: 'base', partId: memberIds[0], stud: 0, receptor: 0 },
    rotation: overrides.rotation ?? 0,
    status: overrides.status ?? 'feasible',
    reasons: overrides.reasons ?? [],
    identityAccepted: false,
  };
}

function physicalOf(trials, stats = {}) {
  return {
    ok: true,
    errors: [],
    warnings: [],
    exclusions: [],
    trials,
    stats: { evaluated: trials.length, truncated: false, budget: 24, ...stats },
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
    ...(overrides.independenceGroup !== undefined ? { independenceGroup: overrides.independenceGroup } : {}),
    ...(overrides.pose !== undefined ? { pose: overrides.pose } : {}),
  };
}

function groupedView(photoId, verdict, gid, overrides = {}) {
  return compView(photoId, verdict, {
    independenceGroup: gid,
    pose: overrides.pose ?? { az: overrides.az ?? 0, el: overrides.el ?? 0, roll: 0 },
    ...overrides,
  });
}

function groupComp(trialId, groupId, verdict, views, overrides = {}) {
  let supportViews = overrides.supportViews;
  let regressViews = overrides.regressViews;
  const grouped = views.some((view) => view.independenceGroup !== undefined && view.independenceGroup !== null);
  if (grouped) {
    const groups = new Map();
    for (const view of views) {
      if (view.independenceGroup === undefined || view.independenceGroup === null) continue;
      if (!groups.has(view.independenceGroup)) groups.set(view.independenceGroup, []);
      groups.get(view.independenceGroup).push(view);
    }
    let supports = 0;
    let regresses = 0;
    for (const members of groups.values()) {
      if (members.some((member) => member.verdict === 'regression')) regresses += 1;
      else if (members.some((member) => member.verdict === 'support')) supports += 1;
    }
    supportViews = supportViews ?? supports;
    regressViews = regressViews ?? regresses;
  } else {
    supportViews = supportViews ?? views.filter((view) => view.verdict === 'support').length;
    regressViews = regressViews ?? views.filter((view) => view.verdict === 'regression').length;
  }
  const netPixels = overrides.netPixels ?? views.reduce((sum, view) => sum + view.gainedPixels - view.lostPixels, 0);
  return {
    trialId,
    groupId,
    verdict,
    supportViews,
    regressViews,
    netPixels,
    reasons: overrides.reasons ?? [],
    ...(overrides.retakeGuidance !== undefined ? { retakeGuidance: overrides.retakeGuidance } : {}),
    views,
    identityAccepted: false,
  };
}

function visualOf(comparisons, extra = {}) {
  return { ok: true, errors: [], warnings: [], comparisons, ...extra };
}

/** Default tower group trial move (p1/p2 translated one stud in x) + improvement evidence. */
function towerTrial(trialId, overrides = {}) {
  const changes = overrides.changes ?? [
    changeOf('p1', '3001', [0, 3, 0], [1, 3, 0]),
    changeOf('p2', '3001', [0, 6, 0], [1, 6, 0]),
  ];
  return groupTrial(trialId, overrides.groupId ?? 'module:tower', overrides.memberIds ?? ['p1', 'p2'], changes, overrides);
}

/** Grouped support views at two independent directions (az 0 / 180). */
function supportPair(prefix = 'v') {
  return [
    groupedView(`${prefix}1`, 'support', 0, { az: 0, el: 0, gainedPixels: 8 }),
    groupedView(`${prefix}2`, 'support', 1, { az: 180, el: 0, gainedPixels: 6 }),
  ];
}

// ═════════════════════════════════════════════════════════════════════════
// planGroupCorrections — discovery, locks, diagnosis
// ═════════════════════════════════════════════════════════════════════════

test('plan: acceptance fixture — module with internal snap parent (locked for single-part Phase36) is eligible together; union residual selects it; alias branch deduped; deterministic and no mutation', () => {
  const model = towerModel();
  const catalog = baseCatalog();
  const review = reviewFor(model);
  const locations = locationsFor(model);
  const contexts = towerExcessContexts();
  const snapshot = snapshotScene(contexts);
  const input = { review, locations, contexts };
  deepFreeze(model);
  deepFreeze(catalog);
  deepFreeze(review);
  deepFreeze(locations);

  const a = planGroupCorrections(model, catalog, input);
  const b = planGroupCorrections(model, catalog, input);
  assert.deepEqual(a, b);
  assertDeterministicJson(a);
  assertScenesUnchanged(contexts, snapshot);
  assert.equal(a.ok, true, JSON.stringify(a.errors));
  assert.deepEqual(a.errors, []);

  // Phase36 single-part planning locks the snap parent (and module members); groups must newly allow them together.
  const p36 = planCorrections(model, catalog, { review, locations, contexts });
  assert.equal(p36.ok, true, JSON.stringify(p36.errors));
  const p36p1 = p36.targets.find((target) => target.partId === 'p1');
  assert.equal(p36p1.locked, true);
  assert.ok(p36p1.lockReasons.some((line) => line.includes('被 p2 作为 snap.on 父件依赖')));
  assert.equal(p36.targets.find((target) => target.partId === 'p2').locked, true);

  const tower = groupOf(a, 'module:tower');
  assert.equal(tower.source, 'module');
  assert.deepEqual(tower.memberIds, ['p1', 'p2']);
  assert.equal(tower.locked, false);
  assert.equal(tower.selected, true);
  assert.equal(tower.selectionType, 'silhouette');
  assert.equal(tower.excluded, null);
  assert.deepEqual(tower.aliases, ['branch:p1']);
  assert.equal(tower.identityAccepted, false);

  // Structure: real rigid clutches, internal snap dependency is NOT a lock, real external support.
  assert.equal(tower.constraints.memberCount, 2);
  assert.equal(tower.constraints.rigidConnected, true);
  assert.equal(tower.constraints.rigidEdges, 1);
  assert.equal(tower.constraints.internalSnapDeps, 1);
  assert.equal(tower.constraints.externalSnapDeps, 0);
  assert.equal(tower.constraints.externalRigidPairs, 1);
  assert.deepEqual(tower.constraints.supportIds, ['base']);
  assert.ok(tower.interfaces.some((item) => item.memberId === 'p1' && item.outsideId === 'base' && item.kind === 'rigid'));
  assert.ok(tower.reasons.some((line) => line.includes('内部 snap 依赖 1 个随组整体移动，不视为锁')));
  assert.ok(tower.reasons.some((line) => line.includes('外部刚性接口')));

  // Union geometric residual (excess), not per-member sum (no double count).
  assert.equal(tower.residual.views.length, 2);
  assert.equal(tower.residual.excessViewCount, 2);
  assert.equal(tower.residual.excessDirections, 2);
  assert.equal(tower.residual.ownerPixels, 2 * (32 + 16));
  assert.equal(tower.residual.excessPixels, 2 * 16);
  assert.ok(tower.reasons.some((line) => line.includes('整组轮廓残差')));

  // Dedupe: branch:p1 is an alias, not a second trial group.
  assert.equal(groupOf(a, 'branch:p1'), undefined);
  assert.deepEqual(a.stats.groups.bySource, { module: 1, subassembly: 0, branch: 1 });
  assert.equal(a.stats.groups.raw, 2);
  assert.equal(a.stats.groups.emitted, 1);
  assert.equal(a.stats.groups.aliases, 1);
  assert.equal(a.stats.groups.omitted, 0);
  assert.deepEqual(a.requests.map((row) => row.groupId), ['module:tower']);
  assert.equal(a.requests[0], tower); // same full Group row
  assert.equal(a.identityAccepted, false);
});

test('plan: explicit groupId selects an eligible healthy group (silhouette clean) without bypassing eligibility; alias id reports requested groupId with canonical alias', () => {
  const model = towerModel();
  const catalog = baseCatalog();
  const review = reviewFor(model);
  const locations = locationsFor(model);
  const contexts = towerHealthyContexts();

  const auto = planGroupCorrections(model, catalog, { review, locations, contexts });
  assert.equal(auto.ok, true, JSON.stringify(auto.errors));
  const autoTower = groupOf(auto, 'module:tower');
  assert.equal(autoTower.selected, false);
  assert.equal(autoTower.locked, false);
  assert.equal(autoTower.residual.excessViewCount, 0);
  assert.equal(autoTower.excluded.code, 'no-signal');
  assert.deepEqual(auto.requests, []);
  assert.ok(codes(auto.warnings).includes('no-group-requests'));

  // explicit scoping to the healthy group: allowed, residual-clean
  const explicit = planGroupCorrections(model, catalog, { review, locations, contexts, groupId: 'module:tower' });
  assert.equal(explicit.ok, true, JSON.stringify(explicit.errors));
  assert.equal(explicit.groups.length, 1);
  const row = explicit.groups[0];
  assert.equal(row.groupId, 'module:tower');
  assert.equal(row.selected, true);
  assert.equal(row.selectionType, 'explicit');
  assert.equal(row.excluded, null);
  assert.ok(row.reasons.some((line) => line.includes('显式 groupId 指定')));
  assert.deepEqual(explicit.requests.map((item) => item.groupId), ['module:tower']);
  assert.equal(explicit.requests[0], row);

  // explicit alias (deduped branch) → requested id reported, canonical kept as alias
  const alias = planGroupCorrections(model, catalog, { review, locations, contexts, groupId: 'branch:p1' });
  assert.equal(alias.ok, true, JSON.stringify(alias.errors));
  assert.equal(alias.groups.length, 1);
  const aliasRow = alias.groups[0];
  assert.equal(aliasRow.groupId, 'branch:p1');
  assert.equal(aliasRow.source, 'branch');
  assert.equal(aliasRow.canonicalGroupId, 'module:tower');
  assert.deepEqual(aliasRow.aliases, ['module:tower']);
  assert.deepEqual(aliasRow.memberIds, ['p1', 'p2']);
  assert.equal(aliasRow.selected, true);
  assert.equal(aliasRow.selectionType, 'explicit');
  // explicit healthy group still requires registered visible owner pixels
  const noContexts = planGroupCorrections(model, catalog, { review, locations, contexts: [], groupId: 'module:tower' });
  assert.equal(noContexts.ok, true, JSON.stringify(noContexts.errors));
  assert.equal(noContexts.groups[0].selected, false);
  assert.equal(noContexts.groups[0].excluded.code, 'unobserved');
  assert.deepEqual(noContexts.requests, []);
});

test('plan: explicit groupId on locked group reports locked (never forced); unknown/invalid groupId is an error', () => {
  const model = towerModel();
  model.parts.find((part) => part.id === 'p2').status = 'confirmed';
  const catalog = baseCatalog();
  const review = reviewFor(model);
  const locations = locationsFor(model);
  const contexts = towerExcessContexts();

  const explicit = planGroupCorrections(model, catalog, { review, locations, contexts, groupId: 'module:tower' });
  assert.equal(explicit.ok, true, JSON.stringify(explicit.errors));
  assert.equal(explicit.groups.length, 1);
  const row = explicit.groups[0];
  assert.equal(row.locked, true);
  assert.equal(row.selected, false);
  assert.equal(row.excluded.code, 'locked');
  assert.ok(row.reasons.some((line) => line.includes('status:confirmed')));
  assert.deepEqual(explicit.requests, []);

  const unknown = planGroupCorrections(model, catalog, { review, locations, contexts, groupId: 'module:ghost' });
  assert.equal(unknown.ok, false);
  assert.ok(codes(unknown.errors).includes('group-id-unknown'));
  assert.deepEqual(unknown.groups, []);
  assert.deepEqual(unknown.requests, []);

  // singleton declared module is not a legal group (unknown for explicit)
  const single = towerModel({ modules: [{ id: 'one', parts: ['p1'] }] });
  const singleRes = planGroupCorrections(single, catalog, { review: reviewFor(single), locations: locationsFor(single), contexts, groupId: 'module:one' });
  assert.equal(singleRes.ok, false);
  assert.ok(codes(singleRes.errors).includes('group-id-unknown'));

  const badId = planGroupCorrections(model, catalog, { review, locations, contexts, groupId: 42 });
  assert.equal(badId.ok, false);
  assert.ok(codes(badId.errors).includes('group-id-invalid'));
});

test('plan: branch detection (complete closure) + dedupe precedence module→subassembly→branch + no splitting declared groups', () => {
  // base + a + b + c stacked with nested snaps; module "stack" = full closure {a,b,c}
  const parts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('a', '3001', { at: [0, 3, 0], step: 2, module: 'stack' }),
    modelPart('b', '3001', { at: [0, 6, 0], step: 2, module: 'stack', snap: { on: 'a' } }),
    modelPart('c', '3001', { at: [0, 9, 0], step: 2, module: 'stack', snap: { on: 'b' } }),
  ];
  const model = modelOf(parts, {
    modules: [{ id: 'stack', parts: ['a', 'b', 'c'] }],
    subassemblies: [{ id: 'towerparts', parts: ['a', 'b', 'c'] }],
  });
  const catalog = baseCatalog();
  const review = reviewFor(model);
  const locations = locationsFor(model);
  const scene = makeScene({ photoId: 's1', az: 0, el: 0 });
  scene.paint('base', 2, 6, 18, 12, { fg: true });
  scene.paint('a', 4, 3, 10, 6, { fg: true });
  scene.paint('b', 4, 1, 10, 3, { fg: false });
  scene.paint('c', 4, 0, 10, 1, { fg: false });
  const plan = planGroupCorrections(model, catalog, { review, locations, contexts: [scene.context()] });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));

  // canonical: module wins over identical subassembly + identical branches
  const stack = groupOf(plan, 'module:stack');
  assert.equal(stack.source, 'module');
  assert.deepEqual(stack.memberIds, ['a', 'b', 'c']);
  assert.deepEqual(stack.aliases, ['subassembly:towerparts', 'branch:a']);
  assert.equal(stack.selected, true);
  assert.equal(stack.selectionType, 'silhouette');

  // nested offshoot branches inside the declared module must not split it (excluded with reasons, never requested)
  const branchB = groupOf(plan, 'branch:b');
  assert.deepEqual(branchB.memberIds, ['b', 'c']);
  assert.equal(branchB.excluded.code, 'declared-partial');
  assert.equal(branchB.selected, false);
  assert.equal(groupOf(plan, 'branch:c'), undefined); // singleton branch is not a group
  assert.equal(plan.stats.groups.aliases, 2);
  assert.deepEqual(plan.requests.map((row) => row.groupId), ['module:stack']);

  // explicit alias subassembly:towerparts reports requested id
  const alias = planGroupCorrections(model, catalog, { review, locations, contexts: [scene.context()], groupId: 'subassembly:towerparts' });
  assert.equal(alias.ok, true, JSON.stringify(alias.errors));
  assert.equal(alias.groups[0].groupId, 'subassembly:towerparts');
  assert.equal(alias.groups[0].canonicalGroupId, 'module:stack');
  assert.deepEqual(alias.groups[0].aliases, ['module:stack', 'branch:a']);
});

test('plan: branch superset of declared module allowed when complete, smaller nested branch split rejected; undeclared chain produces nested branch groups', () => {
  // base + p1 + p2 + p3 chain; module "lower" = {p1, p2}; p3 is snap child of p2 (outside module)
  const parts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('p1', '3001', { at: [0, 3, 0], step: 2, module: 'lower' }),
    modelPart('p2', '3001', { at: [0, 6, 0], step: 2, module: 'lower', snap: { on: 'p1' } }),
    modelPart('p3', '3001', { at: [0, 9, 0], step: 2, snap: { on: 'p2' } }),
  ];
  const model = modelOf(parts, { modules: [{ id: 'lower', parts: ['p1', 'p2'] }] });
  const catalog = baseCatalog();
  const review = reviewFor(model);
  const locations = locationsFor(model);
  const scene = makeScene({ photoId: 's1', az: 0, el: 0 });
  scene.paint('p1', 4, 6, 10, 9, { fg: true });
  scene.paint('p2', 4, 3, 10, 6, { fg: true });
  scene.paint('p3', 4, 0, 10, 3, { fg: false });
  const plan = planGroupCorrections(model, catalog, { review, locations, contexts: [scene.context()] });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));

  // module "lower" leaves p3 as an external dependent → rejected
  const lower = groupOf(plan, 'module:lower');
  assert.equal(lower.locked, false);
  assert.equal(lower.excluded.code, 'external-dependent');
  assert.ok(lower.excluded.msg.includes('p3'));
  assert.ok(lower.excluded.msg.includes('snap.on'));

  // complete branch {p1,p2,p3} (superset of the declared module) is eligible
  const branchP1 = groupOf(plan, 'branch:p1');
  assert.deepEqual(branchP1.memberIds, ['p1', 'p2', 'p3']);
  assert.equal(branchP1.excluded, null);
  assert.equal(branchP1.selected, true);
  assert.equal(branchP1.constraints.rigidEdges, 2);
  assert.equal(branchP1.constraints.internalSnapDeps, 2);

  // smaller branch {p2,p3} partially overlaps declared module → rejected as arbitrary split
  const branchP2 = groupOf(plan, 'branch:p2');
  assert.deepEqual(branchP2.memberIds, ['p2', 'p3']);
  assert.equal(branchP2.excluded.code, 'declared-partial');

  // without the declared module, both complete nested branches are discovered as real candidates
  const free = modelOf(parts.map((part) => ({ ...part, module: undefined })), {});
  const freePlan = planGroupCorrections(free, catalog, { review, locations, contexts: [scene.context()] });
  assert.equal(freePlan.ok, true, JSON.stringify(freePlan.errors));
  assert.deepEqual(groupOf(freePlan, 'branch:p1').memberIds, ['p1', 'p2', 'p3']);
  assert.deepEqual(groupOf(freePlan, 'branch:p2').memberIds, ['p2', 'p3']);
  assert.equal(groupOf(freePlan, 'branch:p1').excluded, null);
  assert.equal(groupOf(freePlan, 'branch:p2').excluded, null);
  assert.equal(groupOf(freePlan, 'branch:p3'), undefined); // singleton branch is not a group
  assert.equal(freePlan.stats.groups.bySource.branch, 2);
});

test('plan: ordinary module label is not a rigidity proof (disconnected label rejected) and p.module-only memberships are discovered', () => {
  const parts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('left', '3001', { at: [0, 3, 0], step: 2, module: 'pair' }),
    modelPart('right', '3001', { at: [0, 3, 4], step: 2, module: 'pair' }),
  ];
  // no module.parts declaration: membership only via p.module fields
  const model = modelOf(parts, { modules: [{ id: 'pair' }] });
  const catalog = baseCatalog();
  const review = reviewFor(model);
  const locations = locationsFor(model);
  const scene = makeScene({ photoId: 's1', az: 0, el: 0 });
  scene.paint('base', 2, 6, 18, 12, { fg: true });
  scene.paint('left', 2, 3, 6, 6, { fg: false });
  scene.paint('right', 8, 3, 12, 6, { fg: false });
  const plan = planGroupCorrections(model, catalog, { review, locations, contexts: [scene.context()] });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const pair = groupOf(plan, 'module:pair');
  assert.deepEqual(pair.memberIds, ['left', 'right']);
  assert.equal(pair.locked, false);
  assert.equal(pair.excluded.code, 'nonrigid');
  assert.equal(pair.selected, false);
  assert.equal(pair.constraints.rigidEdges, 0);
  assert.ok(pair.excluded.msg.includes('right') && pair.excluded.msg.includes('断开'));

  // field-only membership on a genuinely rigid pair works
  const rigidParts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('low', '3001', { at: [0, 3, 0], step: 2, module: 'solid' }),
    modelPart('high', '3001', { at: [0, 6, 0], step: 2, module: 'solid' }),
  ];
  const rigidModel = modelOf(rigidParts, { modules: [{ id: 'solid' }] });
  const ok = planGroupCorrections(rigidModel, catalog, { review: reviewFor(rigidModel), locations: locationsFor(rigidModel), contexts: [] });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  const solid = groupOf(ok, 'module:solid');
  assert.deepEqual(solid.memberIds, ['high', 'low']);
  assert.equal(solid.constraints.rigidConnected, true);
  assert.equal(solid.excluded.code, 'unobserved');
});

test('plan: external dependents block groups (outside locked dependent included); p.mount==p.snap.on is an ordinary dependency; unverified mount / subassemblyAnchor / restSupports / illegalLinks / mechanisms lock', () => {
  // tower + outside snap dependent p3
  const parts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('p1', '3001', { at: [0, 3, 0], step: 2, module: 'tower' }),
    modelPart('p2', '3001', { at: [0, 6, 0], step: 2, module: 'tower', snap: { on: 'p1' }, mount: 'p1' }),
    modelPart('p3', '3001', { at: [0, 9, 0], step: 2, snap: { on: 'p2' } }),
  ];
  const model = modelOf(parts, { modules: [{ id: 'tower', parts: ['p1', 'p2'] }] });
  const catalog = baseCatalog();
  // p2.mount === p2.snap.on (p1) → ordinary internal dependency, not a lock
  const plan = planGroupCorrections(model, catalog, { review: reviewFor(model), locations: locationsFor(model), contexts: [] });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const tower = groupOf(plan, 'module:tower');
  assert.equal(tower.locked, false);
  assert.equal(tower.excluded.code, 'external-dependent');
  assert.ok(tower.excluded.msg.includes('p3'));
  assert.ok(tower.excluded.msg.includes('snap.on'));
  assert.equal(groupOf(plan, 'branch:p1').excluded.code, 'unobserved'); // {p1,p2,p3} complete closure: structurally eligible, just no contexts
  assert.equal(groupOf(plan, 'branch:p1').locked, false);

  // outside dependent that is itself locked (confirmed): the complete branch containing it is locked, module stays external-dependent
  const lockedDep = clone(model);
  lockedDep.parts.find((part) => part.id === 'p3').status = 'confirmed';
  const lockedDepPlan = planGroupCorrections(lockedDep, catalog, { review: reviewFor(lockedDep), locations: locationsFor(lockedDep), contexts: [] });
  assert.equal(groupOf(lockedDepPlan, 'module:tower').excluded.code, 'external-dependent');
  const lockedBranch = groupOf(lockedDepPlan, 'branch:p1');
  assert.equal(lockedBranch.locked, true);
  assert.equal(lockedBranch.excluded.code, 'locked');
  assert.ok(lockedBranch.reasons.some((line) => line.includes('p3') && line.includes('status:confirmed')));

  // mount != snap.on on a group member → locked (unverified mount), reason compact
  const mismount = clone(model);
  mismount.parts.find((part) => part.id === 'p2').mount = 'base';
  const mismountPlan = planGroupCorrections(mismount, catalog, { review: reviewFor(mismount), locations: locationsFor(mismount), contexts: [] });
  const mismountTower = groupOf(mismountPlan, 'module:tower');
  assert.equal(mismountTower.locked, true);
  assert.equal(mismountTower.excluded.code, 'locked');
  assert.ok(mismountTower.reasons.some((line) => line.includes('mount=base') && line.includes('snap.on 不一致')));

  // subassemblyAnchor (3D rig anchor) locks both declarer and anchor
  const anchorParts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('p1', '3001', { at: [0, 3, 0], step: 2, module: 'tower' }),
    modelPart('p2', '3001', { at: [0, 6, 0], step: 2, module: 'tower', subassemblyAnchor: 'p1' }),
  ];
  const anchorModel = modelOf(anchorParts, { modules: [{ id: 'tower', parts: ['p1', 'p2'] }] });
  const anchorPlan = planGroupCorrections(anchorModel, catalog, { review: reviewFor(anchorModel), locations: locationsFor(anchorModel), contexts: [] });
  const anchorTower = groupOf(anchorPlan, 'module:tower');
  assert.equal(anchorTower.locked, true);
  assert.ok(anchorTower.reasons.some((line) => line.includes('subassemblyAnchor')));

  // restSupports / illegalLinks / mechanism membership hard-lock
  const lockedParts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('m1', '3001', { at: [0, 3, 0], step: 2, module: 'mover' }),
    modelPart('m2', '3001', { at: [0, 6, 0], step: 2, module: 'mover' }),
    modelPart('r1', '3001', { at: [0, 9, 0], step: 2, module: 'resty' }),
    modelPart('r2', '3001', { at: [0, 12, 0], step: 2, module: 'resty' }),
    modelPart('l1', '3001', { at: [0, 15, 0], step: 2, module: 'linked' }),
    modelPart('l2', '3001', { at: [0, 18, 0], step: 2, module: 'linked' }),
  ];
  const lockedModel = modelOf(lockedParts, {
    modules: [{ id: 'mover' }, { id: 'resty' }, { id: 'linked' }],
    mechanisms: [{ id: 'hinge-1', type: 'hinge', parts: ['m1'] }],
    restSupports: [{ part: 'r1', note: 'rested angle' }],
    illegalLinks: [{ a: 'l1', b: 'l2' }],
  });
  const lockedPlan = planGroupCorrections(lockedModel, catalog, { review: reviewFor(lockedModel), locations: locationsFor(lockedModel), contexts: [] });
  assert.equal(lockedPlan.ok, true, JSON.stringify(lockedPlan.errors));
  const mover = groupOf(lockedPlan, 'module:mover');
  assert.equal(mover.locked, true);
  assert.ok(mover.reasons.some((line) => line.includes('机构 hinge-1 运动件')));
  const resty = groupOf(lockedPlan, 'module:resty');
  assert.equal(resty.locked, true);
  assert.ok(resty.reasons.some((line) => line.includes('restSupports')));
  const linked = groupOf(lockedPlan, 'module:linked');
  assert.equal(linked.locked, true);
  assert.ok(linked.reasons.some((line) => line.includes('illegalLinks')));
});

test('plan: user/manual/confirmed locks (model flags, lockedFacts authority=user-confirmed, review manual/confirmed, locations inputLocked) enforced; non-user-confirmed lockedFacts ignored', () => {
  const model = towerModel();
  const catalog = baseCatalog();
  const review = reviewFor(model);
  const locations = locationsFor(model);
  const base = planGroupCorrections(model, catalog, { review, locations, contexts: [] });

  const lockedBy = (mutate, check) => {
    const draft = { model: clone(model), review: clone(review), locations: clone(locations), observations: null };
    mutate(draft);
    const res = planGroupCorrections(draft.model, catalog, { review: draft.review, locations: draft.locations, observations: draft.observations, contexts: [] });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const row = groupOf(res, 'module:tower');
    check(row, res);
  };

  lockedBy((d) => { d.model.parts.find((part) => part.id === 'p1').locked = true; }, (row) => {
    assert.equal(row.locked, true);
    assert.ok(row.reasons.some((line) => line.includes('locked:true')));
  });
  lockedBy((d) => { d.model.meta = { lockedPartIds: ['p2'] }; }, (row) => {
    assert.equal(row.locked, true);
    assert.ok(row.reasons.some((line) => line.includes('lockedPartIds')));
  });
  lockedBy((d) => { d.observations = { lockedFacts: [{ key: 'part:p1', value: true, authority: 'user-confirmed', partIds: ['p1'] }] }; }, (row) => {
    assert.equal(row.locked, true);
    assert.ok(row.reasons.some((line) => line.includes('user-confirmed 真值锁 part:p1')));
  });
  lockedBy((d) => { d.review.parts.find((r) => r.partId === 'p2').locked = true; }, (row) => {
    assert.equal(row.locked, true);
    assert.ok(row.reasons.some((line) => line.includes('review 人工锁定')));
  });
  lockedBy((d) => { d.review.parts.find((r) => r.partId === 'p1').confirmedLock = true; }, (row) => {
    assert.equal(row.locked, true);
    assert.ok(row.reasons.some((line) => line.includes('review 确认')));
  });
  lockedBy((d) => { d.locations.parts.find((r) => r.partId === 'p2').inputLocked = true; }, (row) => {
    assert.equal(row.locked, true);
    assert.ok(row.reasons.some((line) => line.includes('inputLocked')));
  });
  lockedBy((d) => { d.model.parts.find((part) => part.id === 'p1').rootAt = [1, 3, 0]; }, (row) => {
    assert.equal(row.locked, true);
    assert.ok(row.reasons.some((line) => line.includes('rootAt')));
  });
  // group-id level locks (model/meta lockedGroupIds, user-confirmed lockedFacts.groupIds) — also cover the deduped branch alias
  lockedBy((d) => { d.model.meta = { lockedGroupIds: ['module:tower'] }; }, (row) => {
    assert.equal(row.locked, true);
    assert.ok(row.reasons.some((line) => line.includes('lockedGroupIds')));
  });
  lockedBy((d) => { d.model.protectedGroupIds = ['branch:p1']; }, (row) => {
    assert.equal(row.locked, true);
    assert.ok(row.reasons.some((line) => line.includes('组编号 branch:p1') && line.includes('protectedGroupIds')));
  });
  lockedBy((d) => {
    d.observations = { lockedFacts: [{ key: 'group:tower', value: true, authority: 'user-confirmed', groupIds: ['module:tower'] }] };
  }, (row) => {
    assert.equal(row.locked, true);
    assert.ok(row.reasons.some((line) => line.includes('user-confirmed 组真值锁')));
  });

  // non user-confirmed lockedFacts do not lock (only authority=user-confirmed is a hard fact)
  const draft = clone(model);
  const res = planGroupCorrections(draft, catalog, {
    review,
    locations,
    observations: { lockedFacts: [{ key: 'guess', value: true, authority: 'inferred', partIds: ['p1'] }] },
    contexts: [],
  });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(groupOf(res, 'module:tower').locked, false);
  assert.deepEqual(base.requests, []);
});

test('plan: subassembly module (subassembly:true) and static declared subassembly are eligible; motion/angled subassembly, mounts, p.subassembly are locked', () => {
  const catalog = baseCatalog();
  // subassembly:true module group (built separately, attached as a whole) — not an automatic lock
  const subModParts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('p1', '3001', { at: [0, 3, 0], step: 2, module: 'wing' }),
    modelPart('p2', '3001', { at: [0, 6, 0], step: 2, module: 'wing' }),
  ];
  const subModModel = modelOf(subModParts, { modules: [{ id: 'wing', subassembly: true }] });
  const subModPlan = planGroupCorrections(subModModel, catalog, { review: reviewFor(subModModel), locations: locationsFor(subModModel), contexts: [] });
  assert.equal(subModPlan.ok, true, JSON.stringify(subModPlan.errors));
  const wingMod = groupOf(subModPlan, 'module:wing');
  assert.equal(wingMod.locked, false);
  assert.equal(wingMod.excluded.code, 'unobserved');
  assert.ok(wingMod.reasons.some((line) => line.includes('subassembly:true')));

  // static declared subassembly (no motion fields) → eligible
  const staticModel = modelOf(subModParts.map((part) => ({ ...part, module: undefined })), {
    subassemblies: [{ id: 'wing', parts: ['p1', 'p2'], anchor: 'base' }],
  });
  const staticPlan = planGroupCorrections(staticModel, catalog, { review: reviewFor(staticModel), locations: locationsFor(staticModel), contexts: [] });
  const wing = groupOf(staticPlan, 'subassembly:wing');
  assert.equal(wing.locked, false);
  assert.equal(wing.excluded.code, 'unobserved');
  assert.equal(wing.constraints.rigidConnected, true);
  assert.deepEqual(wing.constraints.supportIds, ['base']);

  // motion / angled declared subassembly → members locked
  const motionModel = modelOf(subModParts.map((part) => ({ ...part, module: undefined })), {
    subassemblies: [{ id: 'flap', parts: ['p1'], anchor: 'base', pivot: [0, 0, 0], axis: [0, 0, 1], restAngle: 30 }],
  });
  const motionPlan = planGroupCorrections(motionModel, catalog, { review: reviewFor(motionModel), locations: locationsFor(motionModel), contexts: [] });
  assert.equal(motionPlan.ok, true, JSON.stringify(motionPlan.errors));
  assert.equal(motionPlan.groups.length, 0); // singleton motion subassembly is not a group
  const motionModuleModel = modelOf(subModParts, {
    modules: [{ id: 'wing' }],
    subassemblies: [{ id: 'flap', parts: ['p1'], anchor: 'base', pivot: [0, 0, 0], axis: [0, 0, 1], restAngle: 30 }],
  });
  const motionModulePlan = planGroupCorrections(motionModuleModel, catalog, { review: reviewFor(motionModuleModel), locations: locationsFor(motionModuleModel), contexts: [] });
  const motionWing = groupOf(motionModulePlan, 'module:wing');
  assert.equal(motionWing.locked, true);
  assert.ok(motionWing.reasons.some((line) => line.includes('flap') && line.includes('运动/斜装')));

  // explicit model.mounts id and p.subassembly 3D mount member → locked
  const mountModel = modelOf(subModParts, {
    modules: [{ id: 'wing' }],
    mounts: [{ id: 'wing', on: 'base' }],
  });
  const mountPlan = planGroupCorrections(mountModel, catalog, { review: reviewFor(mountModel), locations: locationsFor(mountModel), contexts: [] });
  const mountWing = groupOf(mountPlan, 'module:wing');
  assert.equal(mountWing.locked, true);
  assert.ok(mountWing.reasons.some((line) => line.includes('mounts 挂装')));

  const partMountParts = subModParts.map((part) => (part.id === 'p2' ? { ...part, subassembly: 'wing' } : part));
  const partMountModel = modelOf(partMountParts, { modules: [{ id: 'wing' }] });
  const partMountPlan = planGroupCorrections(partMountModel, catalog, { review: reviewFor(partMountModel), locations: locationsFor(partMountModel), contexts: [] });
  const partMountWing = groupOf(partMountPlan, 'module:wing');
  assert.equal(partMountWing.locked, true);
  assert.ok(partMountWing.reasons.some((line) => line.includes('subassembly=wing')));
});

test('plan: ground-only, isolated and model-sized groups are rejected; nonrigid external interface unavailable', () => {
  const catalog = baseCatalog();
  // ground-only: rigid stack on the ground plus an unconnected part elsewhere
  const groundParts = [
    modelPart('low', '3001', { at: [0, 0, 0], step: 1, module: 'stack' }),
    modelPart('high', '3001', { at: [0, 3, 0], step: 1, module: 'stack' }),
    modelPart('loose', '3001', { at: [10, 20, 0], step: 1 }),
  ];
  const groundModel = modelOf(groundParts, { modules: [{ id: 'stack' }] });
  const groundPlan = planGroupCorrections(groundModel, catalog, { review: reviewFor(groundModel), locations: locationsFor(groundModel), contexts: [] });
  assert.equal(groundPlan.ok, true, JSON.stringify(groundPlan.errors));
  const stack = groupOf(groundPlan, 'module:stack');
  assert.equal(stack.constraints.rigidConnected, true);
  assert.equal(stack.constraints.externalRigidPairs, 0);
  assert.equal(stack.constraints.touchesGround, true);
  assert.equal(stack.excluded.code, 'ground-only');

  // isolated: hovering stack with a separate grounded base below (not connected)
  const isoParts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('low', '3001', { at: [10, 5, 0], step: 1, module: 'hover' }),
    modelPart('high', '3001', { at: [10, 8, 0], step: 1, module: 'hover' }),
  ];
  const isoModel = modelOf(isoParts, { modules: [{ id: 'hover' }] });
  const isoPlan = planGroupCorrections(isoModel, catalog, { review: reviewFor(isoModel), locations: locationsFor(isoModel), contexts: [] });
  const hover = groupOf(isoPlan, 'module:hover');
  assert.equal(hover.constraints.touchesGround, false);
  assert.equal(hover.excluded.code, 'isolated');

  // model-sized: module covering every instance is not a trial group
  const allModel = modelOf([
    modelPart('a', '3001', { at: [0, 0, 0], step: 1, module: 'whole' }),
    modelPart('b', '3001', { at: [0, 3, 0], step: 1, module: 'whole' }),
  ], { modules: [{ id: 'whole' }] });
  const wholePlan = planGroupCorrections(allModel, catalog, { review: reviewFor(allModel), locations: locationsFor(allModel), contexts: [] });
  const whole = groupOf(wholePlan, 'module:whole');
  assert.equal(whole.excluded.code, 'model-sized');
  assert.equal(whole.locked, false);
  assert.equal(whole.selected, false);
});

test('plan: snap-on geometry mismatch, dangling/cyclic snap, forged/unknown memberships are rejected (never silently dropped or forced)', () => {
  const catalog = baseCatalog();
  // snap.on points at a part that is not physically connected (p2 hovering above p1 with snap on p1, but on base instead)
  const staleScene = makeScene({ photoId: 's1', az: 0, el: 0 });
  const staleParts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('p1', '3001', { at: [0, 3, 0], step: 2, module: 'tower' }),
    modelPart('p2', '3001', { at: [0, 3, 4], step: 2, module: 'tower', snap: { on: 'p1' } }),
  ];
  const staleModel = modelOf(staleParts, { modules: [{ id: 'tower', parts: ['p1', 'p2'] }] });
  const stalePlan = planGroupCorrections(staleModel, catalog, { review: reviewFor(staleModel), locations: locationsFor(staleModel), contexts: [staleScene.context()] });
  const stale = groupOf(stalePlan, 'module:tower');
  assert.equal(stale.excluded.code, 'stale-snap');
  assert.ok(stale.excluded.msg.includes('p2') && stale.excluded.msg.includes('snap.on=p1'));

  // dangling snap reference + cyclic snap references
  const danglingParts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('p1', '3001', { at: [0, 3, 0], step: 2, module: 'tower' }),
    modelPart('p2', '3001', { at: [0, 6, 0], step: 2, module: 'tower', snap: { on: 'ghost' } }),
  ];
  const danglingModel = modelOf(danglingParts, { modules: [{ id: 'tower', parts: ['p1', 'p2'] }] });
  const danglingPlan = planGroupCorrections(danglingModel, catalog, { review: reviewFor(danglingModel), locations: locationsFor(danglingModel), contexts: [] });
  assert.equal(groupOf(danglingPlan, 'module:tower').excluded.code, 'stale-snap');

  // forced snap cycle through geometry: a.snap.on=b / b.snap.on=a on two stacked parts
  const cycleParts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('c1', '3001', { at: [0, 3, 0], step: 2, module: 'cyc', snap: { on: 'c2' } }),
    modelPart('c2', '3001', { at: [0, 6, 0], step: 2, module: 'cyc', snap: { on: 'c1' } }),
  ];
  const cycleModel = modelOf(cycleParts, { modules: [{ id: 'cyc', parts: ['c1', 'c2'] }] });
  const cyclePlan = planGroupCorrections(cycleModel, catalog, { review: reviewFor(cycleModel), locations: locationsFor(cycleModel), contexts: [] });
  assert.equal(groupOf(cyclePlan, 'module:cyc').excluded.code, 'stale-snap');

  // forged/unknown member in declared module list
  const forgedParts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('p1', '3001', { at: [0, 3, 0], step: 2 }),
    modelPart('p2', '3001', { at: [0, 6, 0], step: 2 }),
  ];
  const forgedModel = modelOf(forgedParts, { modules: [{ id: 'forged', parts: ['p1', 'p2', 'ghost'] }] });
  const forgedPlan = planGroupCorrections(forgedModel, catalog, { review: reviewFor(forgedModel), locations: locationsFor(forgedModel), contexts: [] });
  assert.equal(forgedPlan.ok, true, JSON.stringify(forgedPlan.errors));
  const forged = groupOf(forgedPlan, 'module:forged');
  assert.equal(forged.excluded.code, 'membership-invalid');
  assert.ok(forged.excluded.msg.includes('ghost'));
  assert.equal(forged.selected, false);
  assert.equal(forgedPlan.requests.length, 0);

  // unknown member with fewer than 2 known members: no group row (singleton), explicit is an error
  const tinyModel = modelOf(forgedParts, { modules: [{ id: 'tiny', parts: ['p1', 'ghost'] }] });
  const tinyPlan = planGroupCorrections(tinyModel, catalog, { review: reviewFor(tinyModel), locations: locationsFor(tinyModel), contexts: [] });
  assert.equal(groupOf(tinyPlan, 'module:tiny'), undefined);
  const tinyExplicit = planGroupCorrections(tinyModel, catalog, { review: reviewFor(tinyModel), locations: locationsFor(tinyModel), contexts: [], groupId: 'module:tiny' });
  assert.equal(tinyExplicit.ok, false);
  assert.ok(codes(tinyExplicit.errors).includes('group-id-unknown'));
});

test('plan: registered-visibility & residual rules — missing views, unregistered contexts, duplicate SHA, overbroad photos, tied depth, low-overlap union residual', () => {
  const model = towerModel();
  const catalog = baseCatalog();
  const review = reviewFor(model);
  const locations = locationsFor(model);

  // 1) contexts absent → warning + no selection, groups stay visible as unobserved
  const absent = planGroupCorrections(model, catalog, { review, locations });
  assert.equal(absent.ok, true, JSON.stringify(absent.errors));
  assert.ok(codes(absent.warnings).includes('contexts-absent'));
  assert.ok(codes(absent.warnings).includes('no-group-requests'));
  const towerAbsent = groupOf(absent, 'module:tower');
  assert.equal(towerAbsent.selected, false);
  assert.equal(towerAbsent.excluded.code, 'unobserved');
  assert.equal(towerAbsent.residual.ownerPixels, 0);
  assert.deepEqual(towerAbsent.residual.views, []);
  assert.deepEqual(absent.requests, []);

  // 2) unregistered contexts are skipped (no registered visibility)
  const unreg = makeScene({ photoId: 'u1', az: 0, el: 0, status: 'ambiguous' });
  unreg.paint('base', 2, 6, 18, 12, { fg: true });
  unreg.paint('p1', 4, 2, 12, 6, { fg: false });
  const unregPlan = planGroupCorrections(model, catalog, { review, locations, contexts: [unreg.context()] });
  assert.equal(unregPlan.ok, true, JSON.stringify(unregPlan.errors));
  assert.equal(unregPlan.stats.contexts.skippedNonRegistered, 1);
  assert.equal(groupOf(unregPlan, 'module:tower').excluded.code, 'unobserved');

  // 3) duplicate SHA photos count once (no double voting)
  const dupA = makeScene({ photoId: 'ph1', tag: 'same-sha', az: 0, el: 0, w: 24, h: 16 });
  dupA.paint('base', 2, 6, 18, 12, { fg: true });
  dupA.paint('p1', 4, 2, 12, 6, { fg: true });
  dupA.paint('p2', 4, 0, 12, 2, { fg: false });
  const dupB = makeScene({ photoId: 'ph2', tag: 'same-sha', az: 180, el: 0, w: 24, h: 16 });
  dupB.paint('base', 2, 6, 18, 12, { fg: true });
  dupB.paint('p1', 4, 2, 12, 6, { fg: true });
  dupB.paint('p2', 4, 0, 12, 2, { fg: false });
  const dupPlan = planGroupCorrections(model, catalog, { review, locations, contexts: [dupB.context(), dupA.context()] });
  assert.equal(dupPlan.ok, true, JSON.stringify(dupPlan.errors));
  assert.equal(dupPlan.stats.contexts.duplicateSha, 1);
  assert.equal(dupPlan.stats.contexts.unique, 1);
  const dupTower = groupOf(dupPlan, 'module:tower');
  assert.equal(dupTower.residual.excessViewCount, 1);
  assert.equal(dupTower.residual.excessDirections, 1);
  assert.equal(dupTower.selected, true);

  // 4) overbroad photo never votes: its residual is ignored
  const over = towerExcessContexts();
  const overReview = reviewFor(model, {}, { photos: [{ photoId: 'ph1', overbroad: { flagged: true } }] });
  const overPlan = planGroupCorrections(model, catalog, { review: overReview, locations, contexts: over });
  assert.equal(overPlan.ok, true, JSON.stringify(overPlan.errors));
  assert.equal(overPlan.stats.contexts.overbroadSkipped, 1);
  const overTower = groupOf(overPlan, 'module:tower');
  assert.equal(overTower.residual.views.length, 1);
  assert.equal(overTower.residual.excessViewCount, 1);
  assert.equal(overTower.selected, true);
  // all contexts overbroad → no registered residual support → not selected
  const allOverReview = reviewFor(model, {}, { photos: [{ photoId: 'ph1', overbroad: { flagged: true } }, { photoId: 'ph2', overbroad: { flagged: true } }] });
  const allOverPlan = planGroupCorrections(model, catalog, { review: allOverReview, locations, contexts: over });
  assert.equal(allOverPlan.stats.contexts.overbroadSkipped, 2);
  assert.equal(groupOf(allOverPlan, 'module:tower').excluded.code, 'unobserved');
  assert.deepEqual(allOverPlan.requests, []);

  // 5) true union residual: group missing foreground adjacent to TWO of its members counts once for the union
  //    p1 and p2 flank a two-column mask-only strip: every strip pixel's owner neighbourhood is {p1, p2},
  //    so the union attributes it to the group even though no single member is a unique owner.
  const scene = makeScene({ photoId: 'm1', az: 0, el: 0, w: 24, h: 20 });
  scene.paint('base', 2, 14, 20, 18, { fg: true });
  scene.paint('p1', 8, 4, 10, 12, { fg: true });
  scene.paint('p2', 12, 4, 14, 12, { fg: true });
  scene.paintMaskOnly(10, 4, 12, 12); // mask-only foreground strip squeezed between p1 and p2 owners
  const unionModel = modelOf([
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('p1', '3001', { at: [0, 3, 0], step: 2, module: 'tower' }),
    modelPart('p2', '3001', { at: [0, 6, 0], step: 2, module: 'tower', snap: { on: 'p1' } }),
  ], { modules: [{ id: 'tower', parts: ['p1', 'p2'] }] });
  const unionPlan = planGroupCorrections(unionModel, catalog, { review: reviewFor(unionModel), locations: locationsFor(unionModel), contexts: [scene.context()] });
  assert.equal(unionPlan.ok, true, JSON.stringify(unionPlan.errors));
  const unionTower = groupOf(unionPlan, 'module:tower');
  assert.equal(unionTower.residual.missingPixels, 16);
  assert.equal(unionTower.residual.missingViewCount, 1);
  assert.equal(unionTower.selected, true);
  assert.equal(unionTower.selectionType, 'silhouette-missing');

  // 6) low-overlap union residual still counts: mostly-outside mask with tiny overlap
  const low = makeScene({ photoId: 'l1', az: 0, el: 0, w: 24, h: 16 });
  low.paint('base', 2, 12, 18, 15, { fg: true });
  low.paint('p1', 4, 4, 12, 8, { fg: false }); // all outside the mask
  low.paint('p2', 4, 2, 12, 4, { fg: false });
  low.paintMaskOnly(4, 8, 5, 9); // a couple of foreground pixels unrelated to the owners
  const lowPlan = planGroupCorrections(model, catalog, { review, locations, contexts: [low.context()] });
  const lowTower = groupOf(lowPlan, 'module:tower');
  assert.equal(lowTower.residual.overlapRatio, 0);
  assert.equal(lowTower.residual.excessViewCount, 1);
  assert.equal(lowTower.selected, true);
  assert.equal(lowTower.selectionType, 'silhouette');
});

test('plan: module hierarchy (child module parts included in parent membership); nested declared groups are not conflicts', () => {
  const parts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('p1', '3001', { at: [0, 3, 0], step: 2, module: 'child' }),
    modelPart('p2', '3001', { at: [0, 6, 0], step: 2, module: 'child', snap: { on: 'p1' } }),
    modelPart('p3', '3001', { at: [0, 3, 4], step: 2, module: 'parent' }),
  ];
  // p3 sits on base at z=4; not rigidly connected to p1/p2 → parent module is nonrigid, child is rigid
  const model = modelOf(parts, { modules: [{ id: 'parent' }, { id: 'child', parent: 'parent' }] });
  const catalog = baseCatalog();
  const plan = planGroupCorrections(model, catalog, { review: reviewFor(model), locations: locationsFor(model), contexts: [] });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const parent = groupOf(plan, 'module:parent');
  assert.deepEqual(parent.memberIds, ['p1', 'p2', 'p3']);
  assert.equal(parent.excluded.code, 'nonrigid'); // declared nesting is not a declared-partial conflict
  const child = groupOf(plan, 'module:child');
  assert.deepEqual(child.memberIds, ['p1', 'p2']);
  assert.equal(child.locked, false);
  assert.equal(child.constraints.rigidConnected, true);
  assert.equal(child.excluded.code, 'unobserved'); // structurally eligible, contexts not provided
});

test('plan: malformed inputs fail closed with explicit errors and empty groups/requests (no misleading success)', () => {
  const model = towerModel();
  const catalog = baseCatalog();
  const review = reviewFor(model);
  const locations = locationsFor(model);
  const contexts = towerExcessContexts();

  const cases = [
    ['model invalid', () => planGroupCorrections({ nope: true }, catalog, { review, locations, contexts }), 'model-invalid'],
    ['model part missing id', () => planGroupCorrections(modelOf([{ part: '3001', at: [0, 0, 0] }]), catalog, { review, locations, contexts }), 'model-part-invalid'],
    ['catalog invalid', () => planGroupCorrections(model, 'not-a-catalog', { review, locations, contexts }), 'catalog-invalid'],
    ['catalog empty', () => planGroupCorrections(model, { parts: {} }, { review, locations, contexts }), 'catalog-empty'],
    ['review not ok', () => planGroupCorrections(model, catalog, { review: { ...review, ok: false }, locations, contexts }), 'review-not-ok'],
    ['review has errors', () => planGroupCorrections(model, catalog, { review: { ...review, errors: [{ code: 'x' }] }, locations, contexts }), 'review-has-errors'],
    ['review unknown row', () => {
      const bad = clone(review);
      bad.parts.push({ partId: 'ghost', part: '3001', status: 'inferred' });
      return planGroupCorrections(model, catalog, { review: bad, locations, contexts });
    }, 'review-row-unknown'],
    ['locations not ok', () => planGroupCorrections(model, catalog, { review, locations: { ...locations, ok: false }, contexts }), 'locations-not-ok'],
    ['locations bad observations', () => planGroupCorrections(model, catalog, { review, locations: locationsFor(model, { p1: { observations: 'nope' } }), contexts }), 'location-row-invalid'],
    ['contexts invalid', () => planGroupCorrections(model, catalog, { review, locations, contexts: 'nope' }), 'contexts-invalid'],
    ['context mask invalid', () => {
      const bad = towerExcessContexts();
      bad[0].frame.mask = new Uint8Array(3);
      return planGroupCorrections(model, catalog, { review, locations, contexts: bad });
    }, 'context-mask-invalid'],
  ];
  for (const [label, run, expectedCode] of cases) {
    const res = run();
    assert.equal(res.ok, false, `${label}: must fail closed`);
    assert.ok(codes(res.errors).includes(expectedCode), `${label}: expected ${expectedCode}, got ${codes(res.errors).join(',')}`);
    assert.deepEqual(res.groups, [], `${label}: no groups on failure`);
    assert.deepEqual(res.requests, [], `${label}: no requests on failure`);
    assert.equal(res.identityAccepted, false);
    assertDeterministicJson(res);
  }

  // unknown review part id via row mismatch
  const badReview = reviewFor(model);
  badReview.parts[1].partId = 'ghost';
  const ghostRes = planGroupCorrections(model, catalog, { review: badReview, locations, contexts });
  assert.equal(ghostRes.ok, false);
  assert.ok(codes(ghostRes.errors).includes('review-row-unknown'));

  // options not an object
  const badOpts = planGroupCorrections(model, catalog, null);
  assert.equal(badOpts.ok, false);
  assert.ok(codes(badOpts.errors).includes('options-invalid'));
});

test('plan: deterministic under input reorder, JSON-safe, no mutation, discovery bound with explicit omitted counts and request budget truncation', () => {
  // bound: 25 modules (2 parts each on a long base) each with internal snap alias → 25 canonical groups, > maxRequests 24
  const catalog = catalogOf([
    { partId: 'BASE', size: [2, 128], h: 3, kind: 'brick' },
    { partId: '3001', size: [2, 4], h: 3, kind: 'brick' },
  ]);
  const parts = [modelPart('base', 'BASE', { at: [0, 0, 0], step: 1 })];
  const modules = [];
  const scene = makeScene({ photoId: 'big1', az: 0, el: 0, w: 120, h: 40 });
  scene.paint('base', 2, 30, 118, 38, { fg: true });
  for (let i = 0; i < 25; i += 1) {
    const tag = String(i).padStart(2, '0');
    const z = i * 4;
    parts.push(modelPart(`a${tag}`, '3001', { at: [0, 3, z], step: 2, module: `m${tag}` }));
    parts.push(modelPart(`b${tag}`, '3001', { at: [0, 6, z], step: 2, module: `m${tag}`, snap: { on: `a${tag}` } }));
    modules.push({ id: `m${tag}`, parts: [`a${tag}`, `b${tag}`] });
    const x = (i % 13) * 8 + 2;
    const y = Math.floor(i / 13) * 8 + 2;
    scene.paint(`a${tag}`, x, y + 2, x + 6, y + 4, { fg: false });
    scene.paint(`b${tag}`, x, y, x + 6, y + 2, { fg: false });
  }
  const bigModel = modelOf(parts, { modules });
  const review = reviewFor(bigModel);
  const locations = locationsFor(bigModel);
  const contexts = [scene.context()];
  const snapshot = snapshotScene(contexts);
  deepFreeze(bigModel);
  deepFreeze(review);
  deepFreeze(locations);

  const first = planGroupCorrections(bigModel, catalog, { review, locations, contexts });
  assert.equal(first.ok, true, JSON.stringify(first.errors));
  assertScenesUnchanged(contexts, snapshot);
  assertDeterministicJson(first);
  assert.equal(first.groups.length, 25);
  assert.equal(first.groups.filter((row) => row.selected).length, GROUP_PLAN_THRESHOLDS.maxRequests);
  assert.equal(first.requests.length, GROUP_PLAN_THRESHOLDS.maxRequests);
  assert.equal(first.stats.groups.requestBudgetTruncated, 1);
  assert.equal(first.stats.groups.aliases, 25); // branch alias per module
  assert.ok(codes(first.warnings).includes('request-budget-truncated'));
  const truncated = groupOf(first, 'module:m24');
  assert.equal(truncated.selected, false);
  assert.equal(truncated.excluded.code, 'request-budget');
  assert.ok(truncated.reasons.some((line) => line.includes('request-budget')));
  assert.equal(first.requests.some((row) => row.groupId === 'module:m24'), false);

  // reorder model parts, modules and contexts → identical output
  const reorderedModel = modelOf(parts.slice().reverse().map((part) => ({ ...part })), { modules: modules.slice().reverse().map((row) => ({ ...row, parts: row.parts.slice().reverse() })) });
  const reorderedReview = { ...clone(review), parts: clone(review.parts).reverse() };
  const reorderedLocations = { ...clone(locations), parts: clone(locations.parts).reverse() };
  const second = planGroupCorrections(reorderedModel, catalog, { review: reorderedReview, locations: reorderedLocations, contexts });
  assert.deepEqual(second, first);
});

// ═════════════════════════════════════════════════════════════════════════
// rankGroupCorrections — conservative group-level ranking
// ═════════════════════════════════════════════════════════════════════════

function plannedTower(overrides = {}) {
  const model = towerModel();
  const catalog = baseCatalog();
  const plan = planGroupCorrections(model, catalog, {
    review: reviewFor(model),
    locations: locationsFor(model),
    contexts: towerExcessContexts(),
    groupId: 'module:tower',
    ...overrides,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.requests.length, 1);
  return plan;
}

test('rank: unique dominating improved group trial → review-candidate with evidence photo IDs and Chinese action', () => {
  const plan = plannedTower();
  const trial = towerTrial('t1');
  const physical = physicalOf([trial]);
  const comps = [groupComp('t1', 'module:tower', 'improved', supportPair('v'))];
  const visual = visualOf(comps);
  const snapshot = clone({ plan, physical, visual });
  const frozen = deepFreeze(clone(snapshot));

  const result = rankGroupCorrections(plan, physical, visual);
  const again = rankGroupCorrections(plan, physical, visual);
  assert.deepEqual(result, again);
  assertDeterministicJson(result);
  assert.deepEqual(deepFreeze(clone({ plan, physical, visual })), frozen, 'inputs must not be mutated');
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.identityAccepted, false);

  const decision = decisionOf(result, 'module:tower');
  assert.equal(decision.status, 'review-candidate');
  assert.equal(decision.trialId, 't1');
  assert.equal(decision.trialKind, 'move');
  assert.deepEqual(decision.memberIds, ['p1', 'p2']);
  assert.deepEqual(decision.photoIds, ['v1', 'v2']);
  assert.equal(decision.regressViews, 0);
  assert.equal(decision.netPixels, 14);
  assert.equal(decision.identityAccepted, false);
  assert.ok(decision.reasons[0].includes('唯一改善候选'));
  const action = result.actions.find((item) => item.groupId === 'module:tower');
  assert.equal(action.code, 'group-correction-review-candidate');
  assert.equal(action.trialId, 't1');
  assert.deepEqual(action.photoIds, ['v1', 'v2']);
  assert.ok(action.msg.includes('建议人工复核'));
  assert.deepEqual(result.stats.decisionsByStatus, { 'review-candidate': 1 });
  assert.equal(result.stats.trials.feasible, 1);
  assert.equal(result.stats.comparisons.improved, 1);
});

test('rank: locked / insufficient (unrequested, zero budget, no trials) / keep decisions and their Chinese actions', () => {
  // locked group
  const lockedModel = towerModel();
  lockedModel.parts.find((part) => part.id === 'p1').locked = true;
  const catalog = baseCatalog();
  const lockedPlan = planGroupCorrections(lockedModel, catalog, { review: reviewFor(lockedModel), locations: locationsFor(lockedModel), contexts: [] });
  assert.equal(lockedPlan.ok, true);
  assert.equal(groupOf(lockedPlan, 'module:tower').locked, true);
  const lockedRank = rankGroupCorrections(lockedPlan, physicalOf([]), visualOf([]));
  assert.equal(lockedRank.ok, true, JSON.stringify(lockedRank.errors));
  const lockedDecision = decisionOf(lockedRank, 'module:tower');
  assert.equal(lockedDecision.status, 'locked');
  assert.equal(lockedDecision.trialId, null);
  assert.ok(lockedDecision.reasons[0].includes('已锁定/受保护'));
  assert.ok(lockedRank.actions.some((action) => action.code === 'group-correction-locked-skip' && action.groupId === 'module:tower'));

  // unrequested (no-signal) group → insufficient, explains empty requests / scope
  const healthy = towerHealthyContexts();
  const healthyModel = towerModel();
  const autoPlan = planGroupCorrections(healthyModel, catalog, { review: reviewFor(healthyModel), locations: locationsFor(healthyModel), contexts: healthy });
  assert.deepEqual(autoPlan.requests, []);
  const autoRank = rankGroupCorrections(autoPlan, physicalOf([]), visualOf([]));
  assert.equal(autoRank.ok, true, JSON.stringify(autoRank.errors));
  const dNoReq = decisionOf(autoRank, 'module:tower');
  assert.equal(dNoReq.status, 'insufficient');
  assert.equal(dNoReq.trialId, null);
  assert.ok(dNoReq.reasons[0].includes('未发出组校正请求'));
  assert.ok(dNoReq.reasons[0].includes('no-signal'));
  assert.ok(autoRank.actions.some((action) => action.code === 'group-correction-insufficient'));

  // zero trials for a requested group → insufficient; zeroBudget stats
  const plan = plannedTower();
  const zero = rankGroupCorrections(plan, physicalOf([]), visualOf([]));
  assert.equal(zero.ok, true, JSON.stringify(zero.errors));
  const dZero = decisionOf(zero, 'module:tower');
  assert.equal(dZero.status, 'insufficient');
  assert.ok(dZero.reasons[0].includes('零预算'));
  assert.equal(zero.stats.zeroBudget, true);
  assert.deepEqual(zero.actions.map((action) => action.code), ['group-correction-insufficient']);

  // feasible trials but no improved → keep (no action)
  const trial = towerTrial('t1');
  const keep = rankGroupCorrections(plan, physicalOf([trial]), visualOf([groupComp('t1', 'module:tower', 'inconclusive', supportPair('k'))]));
  assert.equal(keep.ok, true, JSON.stringify(keep.errors));
  const dKeep = decisionOf(keep, 'module:tower');
  assert.equal(dKeep.status, 'keep');
  assert.equal(dKeep.trialId, null);
  assert.ok(dKeep.reasons[0].includes('improved=0'));
  assert.deepEqual(keep.actions, []);
});

test('rank: tied improved trials → ambiguous with meaningful competingTrialIds only (never nominate an inferior or apply input order)', () => {
  const plan = plannedTower();
  const trials = [
    towerTrial('t-a', { changes: [changeOf('p1', '3001', [0, 3, 0], [1, 3, 0]), changeOf('p2', '3001', [0, 6, 0], [1, 6, 0])] }),
    towerTrial('t-b', { changes: [changeOf('p1', '3001', [0, 3, 0], [0, 3, 1]), changeOf('p2', '3001', [0, 6, 0], [0, 6, 1])] }),
    towerTrial('t-c', { changes: [changeOf('p1', '3001', [0, 3, 0], [2, 3, 0]), changeOf('p2', '3001', [0, 6, 0], [2, 6, 0])] }),
  ];
  // t-a and t-b tie on metrics with distinct evidence; t-c is strictly dominated by both
  const comps = [
    groupComp('t-a', 'module:tower', 'improved', [groupedView('a1', 'support', 0, { az: 0 }), groupedView('a2', 'support', 1, { az: 180 })], { netPixels: 12 }),
    groupComp('t-b', 'module:tower', 'improved', [groupedView('b1', 'support', 0, { az: 90 }), groupedView('b2', 'support', 1, { az: 270 })], { netPixels: 12 }),
    groupComp('t-c', 'module:tower', 'improved', [groupedView('c1', 'support', 0, { az: 45 }), groupedView('c2', 'support', 1, { az: 225 })], { netPixels: 6 }),
  ];
  const result = rankGroupCorrections(plan, physicalOf(trials), visualOf(comps));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const decision = decisionOf(result, 'module:tower');
  assert.equal(decision.status, 'ambiguous');
  assert.equal(decision.trialId, null);
  assert.deepEqual(decision.competingTrialIds, ['t-a', 't-b']); // t-c is weaker and excluded from competing
  assert.ok(decision.reasons.some((line) => line.includes('并列')));
  assert.equal(result.actions[0].code, 'group-correction-ambiguous');
  assert.ok(result.actions[0].msg.includes('t-a') && result.actions[0].msg.includes('t-b'));

  // record-shuffle invariance: compare then reverse all stage row arrays
  const reversed = rankGroupCorrections(plan, { ...clone(physicalOf(trials)), trials: clone(trials).reverse() }, { ...clone(visualOf(comps)), comparisons: clone(comps).reverse() });
  assert.deepEqual(reversed, result);

  // same after-pose set (same projection) + same evidence → duplicate block → ambiguous
  const dupTrial = towerTrial('t-a');
  const dupTrial2 = towerTrial('t-b');
  const views = supportPair('d');
  const dupResult = rankGroupCorrections(plan, physicalOf([dupTrial, dupTrial2]), visualOf([
    groupComp('t-a', 'module:tower', 'improved', views),
    groupComp('t-b', 'module:tower', 'improved', views.map((view) => ({ ...view }))),
  ]));
  assert.equal(dupResult.ok, true, JSON.stringify(dupResult.errors));
  const dupDecision = decisionOf(dupResult, 'module:tower');
  assert.equal(dupDecision.status, 'ambiguous');
  assert.deepEqual(dupDecision.competingTrialIds, ['t-a', 't-b']);
  assert.ok(dupDecision.reasons.some((line) => line.includes('同投影')));
});

test('rank: same-projection duplicate improved trials cannot be bypassed by an inferior unblocked singleton (no weaker winner)', () => {
  const plan = plannedTower();
  // t1 & t2 identical after pose set (same projection key) with identical evidence; t3 strictly weaker & unblocked
  const viewsBig = [groupedView('v1', 'support', 0, { az: 0, gainedPixels: 8 }), groupedView('v2', 'support', 1, { az: 180, gainedPixels: 8 })];
  const viewsSmall = [groupedView('v1', 'support', 0, { az: 0, gainedPixels: 4 }), groupedView('v2', 'support', 1, { az: 180, gainedPixels: 4 })];
  const trials = [
    towerTrial('t1'),
    towerTrial('t2'),
    towerTrial('t3', { changes: [changeOf('p1', '3001', [0, 3, 0], [0, 3, 2]), changeOf('p2', '3001', [0, 6, 0], [0, 6, 2])] }),
  ];
  const result = rankGroupCorrections(plan, physicalOf(trials), visualOf([
    groupComp('t1', 'module:tower', 'improved', viewsBig),
    groupComp('t2', 'module:tower', 'improved', viewsBig.map((view) => ({ ...view }))),
    groupComp('t3', 'module:tower', 'improved', viewsSmall),
  ]));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const decision = decisionOf(result, 'module:tower');
  assert.equal(decision.status, 'ambiguous');
  assert.equal(decision.trialId, null);
  assert.deepEqual(decision.competingTrialIds, ['t1', 't2']);
  assert.equal(result.stats.duplicateProjectionTrials >= 2, true);
});

test('rank: overlapping group winners cannot both be recommended — both become ambiguous overlap conflicts', () => {
  // base + a + b + c snap chain; no declared module → branch:a {a,b,c} and branch:b {b,c} overlap
  const parts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('a', '3001', { at: [0, 3, 0], step: 2 }),
    modelPart('b', '3001', { at: [0, 6, 0], step: 2, snap: { on: 'a' } }),
    modelPart('c', '3001', { at: [0, 9, 0], step: 2, snap: { on: 'b' } }),
  ];
  const model = modelOf(parts);
  const catalog = baseCatalog();
  const scene = makeScene({ photoId: 'w1', az: 0, el: 0, w: 32, h: 24 });
  scene.paint('base', 2, 16, 18, 22, { fg: true });
  scene.paint('a', 4, 11, 12, 14, { fg: false });
  scene.paint('b', 4, 8, 12, 11, { fg: false });
  scene.paint('c', 4, 5, 12, 8, { fg: false });
  const scene2 = makeScene({ photoId: 'w2', az: 180, el: 0, w: 32, h: 24 });
  scene2.paint('base', 2, 16, 18, 22, { fg: true });
  scene2.paint('a', 4, 11, 12, 14, { fg: false });
  scene2.paint('b', 4, 8, 12, 11, { fg: false });
  scene2.paint('c', 4, 5, 12, 8, { fg: false });
  const plan = planGroupCorrections(model, catalog, { review: reviewFor(model), locations: locationsFor(model), contexts: [scene.context(), scene2.context()] });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.requests.map((row) => row.groupId).sort(), ['branch:a', 'branch:b']);

  const trialA = groupTrial('t-a', 'branch:a', ['a', 'b', 'c'], [
    changeOf('a', '3001', [0, 3, 0], [1, 3, 0]),
    changeOf('b', '3001', [0, 6, 0], [1, 6, 0]),
    changeOf('c', '3001', [0, 9, 0], [1, 9, 0]),
  ], { anchor: { parentId: 'base', partId: 'a', stud: 0, receptor: 0 } });
  const trialB = groupTrial('t-b', 'branch:b', ['b', 'c'], [
    changeOf('b', '3001', [0, 6, 0], [1, 6, 0]),
    changeOf('c', '3001', [0, 9, 0], [1, 9, 0]),
  ], { anchor: { parentId: 'a', partId: 'b', stud: 0, receptor: 0 } });
  const physical = physicalOf([trialA, trialB]);
  const visual = visualOf([
    groupComp('t-a', 'branch:a', 'improved', supportPair('a')),
    groupComp('t-b', 'branch:b', 'improved', supportPair('b')),
  ]);
  const result = rankGroupCorrections(plan, physical, visual);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const dA = decisionOf(result, 'branch:a');
  const dB = decisionOf(result, 'branch:b');
  assert.equal(dA.status, 'ambiguous');
  assert.equal(dB.status, 'ambiguous');
  assert.equal(dA.trialId, null);
  assert.equal(dB.trialId, null);
  assert.equal(dA.overlapConflict, true);
  assert.equal(dB.overlapConflict, true);
  assert.deepEqual(dA.competingTrialIds, ['t-a', 't-b']);
  assert.deepEqual(dB.competingTrialIds, ['t-a', 't-b']);
  assert.ok(dA.reasons[0].includes('重叠') && dA.reasons[0].includes('branch:b'));
  assert.equal(result.actions.filter((action) => action.code === 'group-correction-overlap-conflict').length, 2);
  assert.equal(result.stats.overlapConflicts, 1);
  assert.equal(result.stats.overlapConflictGroups, 2);
  assert.equal(result.decisions.some((decision) => decision.status === 'review-candidate'), false);
});

test('rank: independenceGroup semantics (regression precedence, SHA dedup, near directions) reuse Phase36 protections', () => {
  const plan = plannedTower();
  // two grouped support groups at 0° / 180° → valid improvement
  const okRes = rankGroupCorrections(plan, physicalOf([towerTrial('t1')]), visualOf([groupComp('t1', 'module:tower', 'improved', supportPair('v'))]));
  assert.equal(okRes.ok, true, JSON.stringify(okRes.errors));

  // same independenceGroup containing support + regression → regression precedence → improved contradiction
  const mixed = [
    groupedView('v1', 'support', 0, { az: 0, gainedPixels: 8 }),
    groupedView('v2', 'regression', 0, { az: 2, lostPixels: 4 }),
    groupedView('v3', 'support', 1, { az: 180, gainedPixels: 8 }),
  ];
  const regressInGroup = rankGroupCorrections(plan, physicalOf([towerTrial('t1')]), visualOf([
    groupComp('t1', 'module:tower', 'improved', mixed, { regressViews: 1, netPixels: 12 }),
  ]));
  assert.equal(regressInGroup.ok, false);
  assert.ok(codes(regressInGroup.errors).includes('comparison-contradictory'));

  // cross-group duplicate SHA256 (same photo split across two independence groups) → contradictory
  const sharedSha = shaOf('same');
  const dupSha = [
    groupedView('v1', 'support', 0, { az: 0, sha256: sharedSha }),
    groupedView('v2', 'support', 1, { az: 180, sha256: sharedSha }),
  ];
  const shaRes = rankGroupCorrections(plan, physicalOf([towerTrial('t1')]), visualOf([groupComp('t1', 'module:tower', 'improved', dupSha)]));
  assert.equal(shaRes.ok, false);
  assert.ok(codes(shaRes.errors).includes('comparison-contradictory'));

  // near-duplicate directions (≤20° apart) across support groups → contradictory
  const near = [
    groupedView('v1', 'support', 0, { az: 0 }),
    groupedView('v2', 'support', 1, { az: 5 }),
  ];
  const nearRes = rankGroupCorrections(plan, physicalOf([towerTrial('t1')]), visualOf([groupComp('t1', 'module:tower', 'improved', near)]));
  assert.equal(nearRes.ok, false);
  assert.ok(codes(nearRes.errors).includes('comparison-contradictory'));

  // regression verdict → no improvement → keep, grouped regression counts by group
  const regOnly = rankGroupCorrections(plan, physicalOf([towerTrial('t1')]), visualOf([
    groupComp('t1', 'module:tower', 'regressed', [groupedView('v1', 'regression', 0, { az: 0 }), groupedView('v2', 'support', 1, { az: 180 })], { supportViews: 1, regressViews: 1, netPixels: -5 }),
  ]));
  assert.equal(regOnly.ok, true, JSON.stringify(regOnly.errors));
  assert.equal(decisionOf(regOnly, 'module:tower').status, 'keep');

  // grouped support photo IDs: one representative (min photoId) per independent support group, regression groups skipped
  const rows = [
    groupedView('p9', 'support', 0, { az: 0 }),
    groupedView('p4', 'support', 0, { az: 3 }),
    groupedView('p7', 'support', 1, { az: 180 }),
    groupedView('p2', 'support', 2, { az: 90 }),
  ];
  const rep = rankGroupCorrections(plan, physicalOf([towerTrial('t1')]), visualOf([groupComp('t1', 'module:tower', 'improved', rows, { netPixels: 30 })]));
  assert.equal(rep.ok, true, JSON.stringify(rep.errors));
  assert.deepEqual(decisionOf(rep, 'module:tower').photoIds, ['p2', 'p4', 'p7']);
});

test('rank: physical/visual join validation rejects malformed or forged stage data (no non-feasible winner, no membership/pose forgery)', () => {
  const plan = plannedTower();
  const trial = towerTrial('t1');
  const goodComp = () => groupComp('t1', 'module:tower', 'improved', supportPair('v'));
  const expectFailure = (label, p, ph, vi, expectedCode) => {
    const res = rankGroupCorrections(p, ph, vi);
    assert.equal(res.ok, false, `${label}: must fail closed`);
    assert.ok(codes(res.errors).includes(expectedCode), `${label}: expected ${expectedCode}, got ${codes(res.errors).join(',')}`);
    assert.deepEqual(res.decisions, [], `${label}: no decisions on failure`);
    assert.deepEqual(res.actions, [], `${label}: no actions on failure`);
    assertDeterministicJson(res);
  };

  // plan-level failures
  expectFailure('plan not ok', { ...plan, ok: false }, physicalOf([trial]), visualOf([goodComp()]), 'plan-not-ok');
  expectFailure('plan errors', { ...plan, errors: [{ code: 'x', msg: 'x' }] }, physicalOf([trial]), visualOf([goodComp()]), 'plan-has-errors');
  expectFailure('plan groups not array', { ...plan, groups: 'nope' }, physicalOf([trial]), visualOf([goodComp()]), 'plan-invalid');
  expectFailure('plan duplicate group', { ...plan, groups: [...plan.groups, plan.groups[0]] }, physicalOf([trial]), visualOf([goodComp()]), 'plan-group-duplicate');
  const unsorted = clone(plan);
  unsorted.groups[0].memberIds = ['p2', 'p1'];
  expectFailure('plan unsorted members', unsorted, physicalOf([trial]), visualOf([goodComp()]), 'plan-group-invalid');
  const mismatchReq = clone(plan);
  mismatchReq.requests[0].memberIds = ['p1'];
  expectFailure('request row mismatch', mismatchReq, physicalOf([trial]), visualOf([goodComp()]), 'plan-request-invalid');
  const mismatchSource = clone(plan);
  mismatchSource.requests[0].source = 'branch';
  expectFailure('request source mismatch', mismatchSource, physicalOf([trial]), visualOf([goodComp()]), 'plan-request-mismatch');
  const missingReq = clone(plan);
  missingReq.requests = [];
  expectFailure('selected without request', missingReq, physicalOf([trial]), visualOf([goodComp()]), 'plan-request-missing');
  const extraReq = clone(plan);
  extraReq.groups[0].selected = false;
  extraReq.requests[0].selected = false;
  expectFailure('request for unselected group', extraReq, physicalOf([trial]), visualOf([goodComp()]), 'plan-request-unselected');
  const lockedSelected = clone(plan);
  lockedSelected.groups[0].locked = true;
  lockedSelected.requests[0].locked = true;
  expectFailure('locked selected', lockedSelected, physicalOf([trial]), visualOf([goodComp()]), 'plan-group-invalid');

  // physical failures
  expectFailure('physical not ok', plan, { ...physicalOf([trial]), ok: false }, visualOf([goodComp()]), 'physical-not-ok');
  expectFailure('trial duplicate id', plan, physicalOf([trial, { ...trial }]), visualOf([goodComp()]), 'trial-duplicate-id');
  expectFailure('trial unknown group', plan, physicalOf([{ ...trial, groupId: 'module:ghost' }]), visualOf([goodComp()]), 'trial-group-unknown');
  expectFailure('trial kind invalid', plan, physicalOf([{ ...trial, kind: 'replace' }]), visualOf([goodComp()]), 'trial-kind-invalid');
  expectFailure('trial status invalid', plan, physicalOf([{ ...trial, status: 'maybe' }]), visualOf([goodComp()]), 'trial-status-invalid');
  expectFailure('trial rotation invalid', plan, physicalOf([{ ...trial, rotation: 45 }]), visualOf([goodComp()]), 'trial-invalid');
  expectFailure('trial members mismatch', plan, physicalOf([{ ...trial, memberIds: ['p1'] }]), visualOf([goodComp()]), 'trial-invalid');
  expectFailure('trial forged member', plan, physicalOf([{ ...trial, memberIds: ['base', 'p1'] }]), visualOf([goodComp()]), 'trial-members-mismatch');
  expectFailure('trial missing change', plan, physicalOf([{ ...trial, changes: [trial.changes[0]] }]), visualOf([goodComp()]), 'trial-changes-mismatch');
  expectFailure('trial change other instance', plan, physicalOf([{ ...trial, changes: [trial.changes[0], { ...trial.changes[1], partId: 'base' }] }]), visualOf([goodComp()]), 'trial-changes-mismatch');
  expectFailure('trial change non-geometric field', plan, physicalOf([{ ...trial, changes: [trial.changes[0], { ...trial.changes[1], color: 5 }] }]), visualOf([goodComp()]), 'trial-change-invalid');
  expectFailure('trial change pose non-geometric field', plan, physicalOf([{
    ...trial,
    changes: [trial.changes[0], { ...trial.changes[1], after: { ...trial.changes[1].after, module: 'x' } }],
  }]), visualOf([goodComp()]), 'trial-change-invalid');
  expectFailure('trial change design number swapped', plan, physicalOf([{
    ...trial,
    changes: [trial.changes[0], { ...trial.changes[1], after: { ...trial.changes[1].after, part: '3007' } }],
  }]), visualOf([goodComp()]), 'trial-change-invalid');
  expectFailure('trial change incomplete pose', plan, physicalOf([{
    ...trial,
    changes: [trial.changes[0], { ...trial.changes[1], after: { part: '3001', at: [1, 6, 0], rot: 0 } }],
  }]), visualOf([goodComp()]), 'trial-change-invalid');
  expectFailure('trial anchor inside group', plan, physicalOf([{ ...trial, anchor: { parentId: 'p2', partId: 'p2', stud: 0, receptor: 0 } }]), visualOf([goodComp()]), 'trial-anchor-invalid');
  expectFailure('trial anchor missing', plan, physicalOf([{ ...trial, anchor: undefined }]), visualOf([goodComp()]), 'trial-anchor-invalid');
  expectFailure('zero budget with feasible trial', plan, physicalOf([trial], { evaluated: 0 }), visualOf([goodComp()]), 'physical-count-mismatch');

  // visual failures
  expectFailure('visual not ok', plan, physicalOf([trial]), { ...visualOf([goodComp()]), ok: false }, 'visual-not-ok');
  expectFailure('comparison non-feasible trial', plan, physicalOf([{ ...trial, status: 'rejected' }]), visualOf([goodComp()]), 'comparison-non-feasible');
  expectFailure('comparison orphan', plan, physicalOf([trial]), visualOf([{ ...goodComp(), trialId: 'ghost' }]), 'comparison-orphan');
  expectFailure('comparison group mismatch', plan, physicalOf([trial]), visualOf([{ ...goodComp(), groupId: 'branch:p1' }]), 'comparison-group-mismatch');
  expectFailure('comparison verdict invalid', plan, physicalOf([trial]), visualOf([{ ...goodComp(), verdict: 'winner' }]), 'comparison-invalid');
  expectFailure('comparison supportViews inflated', plan, physicalOf([trial]), visualOf([{ ...goodComp(), supportViews: 5 }]), 'comparison-contradictory');
  expectFailure('comparison ungrouped near duplicate', plan, physicalOf([trial]), visualOf([
    groupComp('t1', 'module:tower', 'improved', [compView('u1', 'support', { pose: { az: 0, el: 0 } }), compView('u2', 'support', { pose: { az: 4, el: 0 } })]),
  ]), 'comparison-contradictory');
  expectFailure('comparison missing for feasible trial', plan, physicalOf([trial, towerTrial('t2', { changes: [changeOf('p1', '3001', [0, 3, 0], [1, 3, 1]), changeOf('p2', '3001', [0, 6, 0], [1, 6, 1])] })]), visualOf([goodComp()]), 'comparison-missing');

  // non-feasible trial with comparison can never win; feasible trial without comparison blocks everything
  const rejectedWithComp = rankGroupCorrections(plan, physicalOf([{ ...trial, status: 'rejected' }]), visualOf([goodComp()]));
  assert.equal(rejectedWithComp.ok, false);
  assert.equal(rejectedWithComp.decisions.length, 0);
});

test('rank: zero trials for all requested groups, missing comparisons, and plan/visual error passthrough never produce success claims', () => {
  const plan = plannedTower();
  // trial only for a non-feasible status
  const unverified = rankGroupCorrections(plan, physicalOf([{ ...towerTrial('t1'), status: 'unverified' }]), visualOf([]));
  assert.equal(unverified.ok, true, JSON.stringify(unverified.errors));
  const d = decisionOf(unverified, 'module:tower');
  assert.equal(d.status, 'insufficient');
  assert.ok(d.reasons[0].includes('没有可行组试换'));
  assert.ok(d.reasons[0].includes('unverified=1'));

  // zero trials but non-zero stats.evaluated (budget claimed without rows) → validation allows evaluated 0 only; here evaluated mismatch
  const noTrials = rankGroupCorrections(plan, physicalOf([], { evaluated: 0 }), visualOf([]));
  assert.equal(noTrials.ok, true, JSON.stringify(noTrials.errors));
  assert.equal(decisionOf(noTrials, 'module:tower').status, 'insufficient');
  assert.equal(noTrials.stats.zeroBudget, true);

  // plan with zero groups → decisions empty, ok true; empty requests explained via stats
  const emptyPlan = { ok: true, errors: [], warnings: ['no-group-requests'], groups: [], requests: [], stats: {}, identityAccepted: false };
  const empty = rankGroupCorrections(emptyPlan, physicalOf([]), visualOf([]));
  assert.equal(empty.ok, true, JSON.stringify(empty.errors));
  assert.deepEqual(empty.decisions, []);
  assert.deepEqual(empty.actions, []);
  assert.equal(empty.stats.requested, 0);
  assert.equal(empty.stats.zeroBudget, true);
});

test('plan: discovery cap is explicit (limitOmitted + warning, never silent); no arbitrary member-list override accepted', () => {
  const catalog = catalogOf([
    { partId: 'BASE', size: [2, 528], h: 3, kind: 'brick' },
    { partId: '3001', size: [2, 4], h: 3, kind: 'brick' },
  ]);
  const parts = [modelPart('base', 'BASE', { at: [0, 0, 0], step: 1 })];
  const modules = [];
  for (let i = 0; i < 130; i += 1) {
    const tag = String(i).padStart(2, '0');
    const z = i * 4;
    parts.push(modelPart(`a${tag}`, '3001', { at: [0, 3, z], step: 2, module: `m${tag}` }));
    parts.push(modelPart(`b${tag}`, '3001', { at: [0, 6, z], step: 2, module: `m${tag}`, snap: { on: `a${tag}` } }));
    modules.push({ id: `m${tag}`, parts: [`a${tag}`, `b${tag}`] });
  }
  const model = modelOf(parts, { modules });
  const plan = planGroupCorrections(model, catalog, { review: reviewFor(model), locations: locationsFor(model), contexts: [] });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.groups.length, GROUP_PLAN_THRESHOLDS.maxDiscoveredGroups);
  assert.equal(plan.stats.groups.raw, 260); // 130 modules + 130 deduped branch aliases
  assert.equal(plan.stats.groups.aliases, 130);
  assert.equal(plan.stats.groups.limitOmitted, 2);
  assert.equal(plan.stats.groups.smallOmitted, 0);
  assert.equal(plan.stats.groups.omitted, 2);
  assert.equal(plan.stats.groups.emitted + plan.stats.groups.aliases + plan.stats.groups.omitted, plan.stats.groups.raw);
  assert.ok(codes(plan.warnings).includes('groups-truncated'));
  assert.equal(groupOf(plan, 'module:m99'), undefined); // lexicographically last ids fall beyond the discovery cap, counted explicitly as omitted
  assert.equal(groupOf(plan, 'module:m98'), undefined);
  assert.equal(groupOf(plan, 'module:m00') !== undefined, true);
  assertDeterministicJson(plan);

  // no arbitrary member-list override: extra options are ignored, only discovered group ids can scope the report
  const tower = towerModel();
  const baseCatalogInfo = baseCatalog();
  const review = reviewFor(tower);
  const locations = locationsFor(tower);
  const contexts = towerHealthyContexts();
  const scoped = planGroupCorrections(tower, baseCatalogInfo, { review, locations, contexts, groupId: 'module:tower' });
  const withOverride = planGroupCorrections(tower, baseCatalogInfo, { review, locations, contexts, groupId: 'module:tower', memberIds: ['base', 'p1'], members: ['base', 'p1'] });
  assert.deepEqual(withOverride, scoped);
  assert.deepEqual(withOverride.groups[0].memberIds, ['p1', 'p2']);
});

test('plan: group union residual scales to large group silhouettes — a thin boundary strip (low ratio, ≥4 px) still selects; <4 px noise does not', () => {
  const model = towerModel();
  const catalog = baseCatalog();
  const review = reviewFor(model);
  const locations = locationsFor(model);

  const big = makeScene({ photoId: 'big1', az: 0, el: 0, w: 80, h: 70 });
  big.paint('base', 70, 60, 78, 68, { fg: true });
  big.paint('p1', 10, 10, 70, 60, { fg: true }); // 60x50 = 3000 owner pixels inside mask
  big.paint('p1', 10, 10, 12, 13, { fg: false }); // 2x3 = 6 excess pixels only (ratio 0.002)
  const flagged = planGroupCorrections(model, catalog, { review, locations, contexts: [big.context()] });
  assert.equal(flagged.ok, true, JSON.stringify(flagged.errors));
  const towerFlagged = groupOf(flagged, 'module:tower');
  assert.equal(towerFlagged.residual.ownerPixels, 3000);
  assert.equal(towerFlagged.residual.excessPixels, 6);
  assert.equal(towerFlagged.residual.maxExcessRatio, 0.002);
  assert.equal(towerFlagged.residual.excessViewCount, 1);
  assert.equal(towerFlagged.selected, true);
  assert.equal(towerFlagged.selectionType, 'silhouette');

  // below the absolute pixel floor (< 4 px) the same thin strip is noise, not signal
  const tiny = makeScene({ photoId: 'tiny1', az: 0, el: 0, w: 80, h: 70 });
  tiny.paint('base', 70, 60, 78, 68, { fg: true });
  tiny.paint('p1', 10, 10, 70, 60, { fg: true });
  tiny.paint('p1', 10, 10, 11, 13, { fg: false }); // 1x3 = 3 excess pixels
  const quiet = planGroupCorrections(model, catalog, { review, locations, contexts: [tiny.context()] });
  const towerQuiet = groupOf(quiet, 'module:tower');
  assert.equal(towerQuiet.residual.excessPixels, 3);
  assert.equal(towerQuiet.residual.excessViewCount, 0);
  assert.equal(towerQuiet.excluded.code, 'no-signal');
  assert.deepEqual(quiet.requests, []);
});

// ═════════════════════════════════════════════════════════════════════════
// rankGroupCorrections — camera-vs-movement ambiguity (B: verdict=unusable,
// independenceGroup=null, reasons include camera-vs-movement-ambiguity)
// ═════════════════════════════════════════════════════════════════════════

const CAMERA_AMBIGUITY = 'camera-vs-movement-ambiguity';

/** B-shaped ambiguous views: one usable direction left + one unusable view (independenceGroup=null). */
function cameraAmbiguousViews() {
  return [
    groupedView('amb-a', 'neutral', 0, { az: 0, el: 0 }),
    compView('amb-b', 'unusable', { independenceGroup: null, pose: { az: 180, el: 0, roll: 0 } }),
  ];
}

function cameraAmbiguousComp(trialId, groupId, overrides = {}, views = cameraAmbiguousViews()) {
  return groupComp(trialId, groupId, 'inconclusive', views, {
    reasons: [CAMERA_AMBIGUITY],
    retakeGuidance: '请补拍右前方 45° 与右后方 135° 两个整机视角，并确认相机未变焦或位移后重拍。',
    ...overrides,
  });
}

test('rank: all feasible comparisons inconclusive from camera-vs-movement-ambiguity with <2 usable directions → insufficient (not keep) with Chinese retake guidance, affected photo IDs, dedicated action and one aggregated warning', () => {
  const plan = plannedTower();
  const trial = towerTrial('t1');
  const physical = physicalOf([trial]);
  const visual = visualOf([cameraAmbiguousComp('t1', 'module:tower')]);
  const snapshot = clone({ plan, physical, visual });
  deepFreeze(clone(snapshot));

  const result = rankGroupCorrections(plan, physical, visual);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  // score fields are untouched: this is a diagnosis/status change only.
  assert.equal(result.stats.trials.total, 1);
  assert.equal(result.stats.trials.feasible, 1);
  assert.equal(result.stats.comparisons.total, 1);
  assert.equal(result.stats.comparisons.inconclusive, 1);
  assert.equal(result.stats.comparisons.improved, 0);
  assert.deepEqual(result.stats.decisionsByStatus, { insufficient: 1 });
  assert.deepEqual(deepFreeze(clone({ plan, physical, visual })), snapshot, 'inputs must not be mutated');

  const decision = decisionOf(result, 'module:tower');
  assert.equal(decision.status, 'insufficient');
  assert.equal(decision.trialId, null);
  assert.equal(decision.identityAccepted, false);
  assert.equal(decision.reasons[0].includes(CAMERA_AMBIGUITY), true);
  assert.equal(decision.reasons[0].includes('独立可用方向'), true);
  assert.equal(decision.reasons[0].includes('1 个'), true);
  assert.equal(decision.status === 'keep', false);
  // affected photo IDs = the unusable view photo that cannot separate camera shift from group movement
  assert.deepEqual(decision.photoIds, ['amb-b']);
  // actionable Chinese retake guidance from B is surfaced, plus the usable-direction count
  assert.ok(decision.guidance.includes('请补拍右前方 45° 与右后方 135° 两个整机视角'));
  assert.ok(decision.guidance.includes('独立可用方向仅 1 个'));

  // exactly one dedicated action, carrying group id + affected photos + Chinese guidance
  assert.equal(result.actions.length, 1);
  const action = result.actions[0];
  assert.equal(action.code, 'group-correction-camera-ambiguity-retake');
  assert.equal(action.groupId, 'module:tower');
  assert.deepEqual(action.photoIds, ['amb-b']);
  assert.equal(action.trialId, undefined);
  assert.ok(action.msg.includes('相机位移与整组移动歧义'));
  assert.ok(action.msg.includes('请补拍右前方 45° 与右后方 135° 两个整机视角'));
  assert.ok(action.msg.includes('受影响照片：amb-b'));
  assert.equal(/apply/i.test(action.code), false);

  // one aggregated warning, no identical duplicates
  const cameraWarnings = result.warnings.filter((row) => row.code === 'group-camera-ambiguity-insufficient');
  assert.equal(cameraWarnings.length, 1);
  assert.equal(cameraWarnings[0].groupId, undefined);
  assert.equal(new Set(result.warnings.map((row) => JSON.stringify(row))).size, result.warnings.length);
  assertDeterministicJson(result);

  // default Chinese guidance when B gives none (still actionable) and affected photos fall back to involved views
  const noGuidance = groupComp('t1', 'module:tower', 'inconclusive', cameraAmbiguousViews(), { reasons: [CAMERA_AMBIGUITY] });
  const fallback = rankGroupCorrections(plan, physicalOf([trial]), visualOf([noGuidance]));
  assert.equal(fallback.ok, true, JSON.stringify(fallback.errors));
  const fbDecision = decisionOf(fallback, 'module:tower');
  assert.equal(fbDecision.status, 'insufficient');
  assert.ok(fbDecision.guidance.includes('夹角 ≥ 20°'));
  assert.deepEqual(fbDecision.photoIds, ['amb-b']); // unusable view is still the affected photo
  assert.equal(fallback.actions[0].code, 'group-correction-camera-ambiguity-retake');

  // all views unusable (0 usable directions): still insufficient; when no unusable view exists, fall back to all involved photos
  const allUnusable = [
    compView('u1', 'unusable', { independenceGroup: null, pose: { az: 0, el: 0, roll: 0 } }),
    compView('u2', 'unusable', { independenceGroup: null, pose: { az: 180, el: 0, roll: 0 } }),
  ];
  const zeroDir = rankGroupCorrections(plan, physicalOf([trial]), visualOf([
    cameraAmbiguousComp('t1', 'module:tower', {}, allUnusable),
  ]));
  assert.equal(zeroDir.ok, true, JSON.stringify(zeroDir.errors));
  const zeroDecision = decisionOf(zeroDir, 'module:tower');
  assert.equal(zeroDecision.status, 'insufficient');
  assert.ok(zeroDecision.reasons[0].includes('0 个独立可用方向'));
  assert.deepEqual(zeroDecision.photoIds, ['u1', 'u2']);
});

test('rank: camera ambiguity branch does not fire when two independent usable directions remain, when evidence was usable, or when a trustworthy regression veto exists (ordinary keep / winner preserved)', () => {
  const plan = plannedTower();

  // 1) camera-ambiguity code present but TWO independent usable directions remain → ordinary keep (not insufficient)
  const twoUsable = [
    groupedView('g1', 'support', 0, { az: 0 }),
    groupedView('g2', 'support', 1, { az: 180 }),
    compView('g3', 'unusable', { independenceGroup: null, pose: { az: 90, el: 0, roll: 0 } }),
  ];
  const stillUsable = rankGroupCorrections(plan, physicalOf([towerTrial('t1')]), visualOf([
    cameraAmbiguousComp('t1', 'module:tower', {}, twoUsable),
  ]));
  assert.equal(stillUsable.ok, true, JSON.stringify(stillUsable.errors));
  const dUsable = decisionOf(stillUsable, 'module:tower');
  assert.equal(dUsable.status, 'keep');
  assert.equal(dUsable.trialId, null);
  assert.ok(dUsable.reasons[0].includes('improved=0'));
  assert.equal(dUsable.reasons.some((line) => line.includes(CAMERA_AMBIGUITY)), false);
  assert.deepEqual(stillUsable.actions, []);
  assert.equal(stillUsable.warnings.some((row) => row.code === 'group-camera-ambiguity-insufficient'), false);

  // 2) inconclusive without the camera code, only one usable direction → ordinary keep (usable evidence, no improvement)
  const otherReason = groupComp('t1', 'module:tower', 'inconclusive', cameraAmbiguousViews(), { reasons: ['low-support'] });
  const plainKeep = rankGroupCorrections(plan, physicalOf([towerTrial('t1')]), visualOf([otherReason]));
  assert.equal(plainKeep.ok, true, JSON.stringify(plainKeep.errors));
  assert.equal(decisionOf(plainKeep, 'module:tower').status, 'keep');

  // 3) trustworthy regression veto: one camera-ambiguous inconclusive + one regressed trial → keep with regressed count, never insufficient
  const regressedViews = [
    groupedView('r1', 'regression', 0, { az: 0, lostPixels: 6 }),
    groupedView('r2', 'support', 1, { az: 180 }),
  ];
  const veto = rankGroupCorrections(plan, physicalOf([
    towerTrial('t1'),
    towerTrial('t2', { changes: [changeOf('p1', '3001', [0, 3, 0], [2, 3, 0]), changeOf('p2', '3001', [0, 6, 0], [2, 6, 0])] }),
  ]), visualOf([
    cameraAmbiguousComp('t1', 'module:tower', {}, cameraAmbiguousViews()),
    groupComp('t2', 'module:tower', 'regressed', regressedViews, { netPixels: -6 }),
  ]));
  assert.equal(veto.ok, true, JSON.stringify(veto.errors));
  const dVeto = decisionOf(veto, 'module:tower');
  assert.equal(dVeto.status, 'keep');
  assert.ok(dVeto.reasons[0].includes('regressed=1'));
  assert.equal(veto.actions.some((action) => action.code === 'group-correction-camera-ambiguity-retake'), false);

  // 4) a valid winner supported by two other independent views is NOT blocked by an additional camera-ambiguous trial
  const winner = rankGroupCorrections(plan, physicalOf([
    towerTrial('t1', { changes: [changeOf('p1', '3001', [0, 3, 0], [0, 3, 2]), changeOf('p2', '3001', [0, 6, 0], [0, 6, 2])] }),
    towerTrial('t2', { changes: [changeOf('p1', '3001', [0, 3, 0], [1, 3, 0]), changeOf('p2', '3001', [0, 6, 0], [1, 6, 0])] }),
  ]), visualOf([
    cameraAmbiguousComp('t1', 'module:tower', {}, cameraAmbiguousViews()),
    groupComp('t2', 'module:tower', 'improved', supportPair('w')),
  ]));
  assert.equal(winner.ok, true, JSON.stringify(winner.errors));
  const dWin = decisionOf(winner, 'module:tower');
  assert.equal(dWin.status, 'review-candidate');
  assert.equal(dWin.trialId, 't2');
  assert.deepEqual(dWin.photoIds, ['w1', 'w2']);
  assert.equal(winner.actions.some((action) => action.code === 'group-correction-review-candidate'), true);
  assert.equal(winner.actions.some((action) => action.code === 'group-correction-camera-ambiguity-retake'), false);
  assert.equal(winner.warnings.some((row) => row.code === 'group-camera-ambiguity-insufficient'), false);
});

test('rank: multiple camera-ambiguous groups each get insufficient with affected photos but only ONE aggregated warning (no identical warning flood); malformed reasons/retakeGuidance are rejected', () => {
  // two overlapping branch groups {a,b,c} and {b,c}; both requested and both camera-ambiguous
  const parts = [
    modelPart('base', '3007', { at: [0, 0, 0], step: 1 }),
    modelPart('a', '3001', { at: [0, 3, 0], step: 2 }),
    modelPart('b', '3001', { at: [0, 6, 0], step: 2, snap: { on: 'a' } }),
    modelPart('c', '3001', { at: [0, 9, 0], step: 2, snap: { on: 'b' } }),
  ];
  const model = modelOf(parts);
  const catalog = baseCatalog();
  const scene = makeScene({ photoId: 'w1', az: 0, el: 0, w: 32, h: 24 });
  scene.paint('base', 2, 16, 18, 22, { fg: true });
  scene.paint('a', 4, 11, 12, 14, { fg: false });
  scene.paint('b', 4, 8, 12, 11, { fg: false });
  scene.paint('c', 4, 5, 12, 8, { fg: false });
  const plan = planGroupCorrections(model, catalog, { review: reviewFor(model), locations: locationsFor(model), contexts: [scene.context()] });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.requests.map((row) => row.groupId).sort(), ['branch:a', 'branch:b']);

  const trialA = groupTrial('t-a', 'branch:a', ['a', 'b', 'c'], [
    changeOf('a', '3001', [0, 3, 0], [1, 3, 0]),
    changeOf('b', '3001', [0, 6, 0], [1, 6, 0]),
    changeOf('c', '3001', [0, 9, 0], [1, 9, 0]),
  ], { anchor: { parentId: 'base', partId: 'a', stud: 0, receptor: 0 } });
  const trialB = groupTrial('t-b', 'branch:b', ['b', 'c'], [
    changeOf('b', '3001', [0, 6, 0], [1, 6, 0]),
    changeOf('c', '3001', [0, 9, 0], [1, 9, 0]),
  ], { anchor: { parentId: 'a', partId: 'b', stud: 0, receptor: 0 } });
  const physical = physicalOf([trialA, trialB]);
  const visual = visualOf([
    cameraAmbiguousComp('t-a', 'branch:a', {}, [
      groupedView('pa-1', 'neutral', 0, { az: 0 }),
      compView('pa-2', 'unusable', { independenceGroup: null, pose: { az: 180, el: 0, roll: 0 } }),
    ]),
    cameraAmbiguousComp('t-b', 'branch:b', {}, [
      groupedView('pb-1', 'neutral', 0, { az: 0 }),
      compView('pb-2', 'unusable', { independenceGroup: null, pose: { az: 180, el: 0, roll: 0 } }),
    ]),
  ]);
  const result = rankGroupCorrections(plan, physical, visual);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  for (const groupId of ['branch:a', 'branch:b']) {
    const decision = decisionOf(result, groupId);
    assert.equal(decision.status, 'insufficient');
    assert.equal(decision.trialId, null);
    assert.equal(decision.reasons[0].includes(CAMERA_AMBIGUITY), true);
    assert.equal(decision.photoIds.length, 1);
  }
  assert.deepEqual(decisionOf(result, 'branch:a').photoIds, ['pa-2']);
  assert.deepEqual(decisionOf(result, 'branch:b').photoIds, ['pb-2']);
  assert.equal(result.actions.length, 2);
  assert.ok(result.actions.every((action) => action.code === 'group-correction-camera-ambiguity-retake'));
  assert.equal(result.actions.find((action) => action.groupId === 'branch:a').photoIds[0], 'pa-2');
  // one aggregated warning only; no identical duplicates in the warning list
  const cameraWarnings = result.warnings.filter((row) => row.code === 'group-camera-ambiguity-insufficient');
  assert.equal(cameraWarnings.length, 1);
  assert.ok(cameraWarnings[0].msg.includes('2 个分组'));
  assert.equal(new Set(result.warnings.map((row) => JSON.stringify(row))).size, result.warnings.length);

  // malformed comparison reasons / retakeGuidance fail closed (no status change, no decisions)
  const planTower = plannedTower();
  const trial = towerTrial('t1');
  const badReasons = groupComp('t1', 'module:tower', 'inconclusive', cameraAmbiguousViews());
  badReasons.reasons = CAMERA_AMBIGUITY; // string instead of array
  const badReasonsRes = rankGroupCorrections(planTower, physicalOf([trial]), visualOf([badReasons]));
  assert.equal(badReasonsRes.ok, false);
  assert.ok(codes(badReasonsRes.errors).includes('comparison-invalid'));
  assert.deepEqual(badReasonsRes.decisions, []);
  assert.deepEqual(badReasonsRes.actions, []);

  const badGuidance = cameraAmbiguousComp('t1', 'module:tower');
  badGuidance.retakeGuidance = 42; // neither string nor string array
  const badGuidanceRes = rankGroupCorrections(planTower, physicalOf([trial]), visualOf([badGuidance]));
  assert.equal(badGuidanceRes.ok, false);
  assert.ok(codes(badGuidanceRes.errors).includes('comparison-invalid'));
  assert.deepEqual(badGuidanceRes.decisions, []);

  // string-array retakeGuidance is also accepted and joined into the Chinese guidance
  const listGuidance = cameraAmbiguousComp('t1', 'module:tower');
  listGuidance.retakeGuidance = ['先补拍右前方 45° 整机视角', '再补拍右后方 135° 整机视角'];
  const listRes = rankGroupCorrections(planTower, physicalOf([trial]), visualOf([listGuidance]));
  assert.equal(listRes.ok, true, JSON.stringify(listRes.errors));
  const listDecision = decisionOf(listRes, 'module:tower');
  assert.equal(listDecision.status, 'insufficient');
  assert.ok(listDecision.guidance.includes('先补拍右前方 45° 整机视角；再补拍右后方 135° 整机视角'));
});
