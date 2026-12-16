// Phase 37 (A): 刚体组平移与旋转物理试算及安全门禁测试。
// 自包含夹具 + 真实合并目录；无绝对路径、无 out/ 依赖、不修改输入、串行执行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { mergeCatalogParts, partBoxes, partConnectors, snapPart, validate } from '../src/core/core.js';
import { recompute } from '../src/core/assembly/mounts.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { trialGroupCorrections, GROUP_TRIALS_FORMAT } from '../src/core/repair/group-trials.js';

const read = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(read('../catalog/parts-ldraw.json').parts, read('../catalog/parts.json').parts),
  colors: read('../catalog/colors.json').colors,
};

const mkModel = (parts, steps = [{ n: 1, title: 'base' }, { n: 2, title: 'upper' }], extra = {}) => ({
  format: 'brickbuild',
  version: '0.2',
  meta: { name: 'phase37-a-fixture', ...(extra.meta || {}) },
  parts,
  steps,
  ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'meta')),
});

const boxSig = (p, def) => JSON.stringify(
  partBoxes(p, def)
    .map((b) => [Math.round(b.x0 * 1e4), Math.round(b.x1 * 1e4), Math.round(b.y0 * 1e4), Math.round(b.y1 * 1e4), Math.round(b.z0 * 1e4), Math.round(b.z1 * 1e4)])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4] || a[5] - b[5])
);

const replayGroupAndVerify = (baseModel, trial) => {
  assert.equal(trial.identityAccepted, false);
  assert.equal(trial.changes.length, trial.memberIds.length, 'changes must cover every member');
  assert.deepEqual(trial.changes.map((c) => c.partId), trial.memberIds, 'changes must align with sorted memberIds');

  const changeById = new Map(trial.changes.map((c) => [c.partId, c]));
  const patchedModel = JSON.parse(JSON.stringify(baseModel));
  const memberSet = new Set(trial.memberIds);

  for (let i = 0; i < patchedModel.parts.length; i++) {
    const orig = patchedModel.parts[i];
    if (!memberSet.has(orig.id)) continue;
    const ch = changeById.get(orig.id);
    assert.ok(ch, `missing change for ${orig.id}`);
    assert.equal(ch.after.part, orig.part, 'group trial must not change design number');
    assert.equal(Object.values(ch.after).includes(undefined), false, 'after pose must not contain undefined');
    patchedModel.parts[i] = { ...orig, ...JSON.parse(JSON.stringify(ch.after)) };
    // Non-geometric fields preserved
    assert.equal(patchedModel.parts[i].color, orig.color);
    assert.equal(patchedModel.parts[i].module, orig.module);
    assert.equal(patchedModel.parts[i].step, orig.step);
    assert.equal(patchedModel.parts[i].status, orig.status);
  }

  const report = validate(patchedModel, catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `replayed validate errors: ${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);

  const recompModel = JSON.parse(JSON.stringify(patchedModel));
  recompute(recompModel, catalog);
  assert.deepEqual(
    recompModel.parts.map((p) => p.id),
    baseModel.parts.map((p) => p.id),
    'recompute must preserve exact part ordering'
  );

  for (let i = 0; i < patchedModel.parts.length; i++) {
    const patched = patchedModel.parts[i];
    const recomp = recompModel.parts[i];
    const def = catalog.parts[patched.part];
    assert.equal(boxSig(recomp, def), boxSig(patched, def), `recompute drifted boxes for ${patched.id}`);
    assert.equal(recomp.rot ?? 0, patched.rot ?? 0, `recompute drifted rot for ${patched.id}`);
    assert.equal(recomp.up || '+y', patched.up || '+y', `recompute drifted up for ${patched.id}`);
    if (!memberSet.has(patched.id)) {
      const orig = baseModel.parts[i];
      assert.equal(boxSig(recomp, def), boxSig(orig, def), `non-target ${orig.id} drifted under recompute`);
    }
  }
  return { patchedModel, recompModel, report };
};

test('G01. positive 2+ part 1-stud move on protected base, internal snap parent, rootAt, ordinary mount==snap.on, and unsnapped group', () => {
  // Wide confirmed/protected base 3007 (8x2) at step 1; rigid tower (mid + top) with nested snap + rootAt + mount==snap.on
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed', locked: true, protected: true };
  const mid = snapPart(base, catalog.parts['3007'], 2, {
    id: 'mid', part: '3004', color: 4, module: 'tower', status: 'inferred', step: 2,
  }, catalog.parts['3004'], 0);
  mid.rootAt = [...mid.at];
  mid.snap = { on: 'base', stud: 2, receptor: 0 };
  mid.mount = 'base'; // ordinary mount === snap.on without model.mounts

  const top = snapPart(mid, catalog.parts['3004'], 1, {
    id: 'top', part: '3024', color: 14, module: 'tower', status: 'inferred', step: 2,
  }, catalog.parts['3024'], 0);
  top.rootAt = [...top.at];
  top.snap = { on: 'mid', stud: 1, receptor: 0 };
  top.mount = 'mid';

  const m = mkModel([base, mid, top]);
  assert.equal(validate(m, catalog, STRICT_OPTS).ok, true);

  const r = trialGroupCorrections(m, catalog, [{ groupId: 'module:tower', memberIds: ['top', 'mid'] }]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
  assert.equal(r.stats.format, GROUP_TRIALS_FORMAT);
  assert.equal(r.stats.eligibleGroups, 1);

  const movePlusX = r.trials.find((t) => {
    if (t.groupId !== 'module:tower' || t.kind !== 'move' || t.status !== 'feasible') return false;
    const chMid = t.changes.find((c) => c.partId === 'mid');
    const chTop = t.changes.find((c) => c.partId === 'top');
    return chMid.after.at[0] === mid.at[0] + 1 && chMid.after.at[2] === mid.at[2]
      && chTop.after.at[0] === top.at[0] + 1 && chTop.after.at[2] === top.at[2];
  });
  assert.ok(movePlusX, 'must find verified 1-stud +x move for whole rigid tower');
  assert.equal(movePlusX.rotation, 0);
  assert.equal(movePlusX.anchor.parentId, 'base');
  assert.equal(movePlusX.anchor.partId, 'mid');
  assert.deepEqual(movePlusX.memberIds, ['mid', 'top']);
  const chMid = movePlusX.changes.find((c) => c.partId === 'mid');
  const chTop = movePlusX.changes.find((c) => c.partId === 'top');
  assert.deepEqual(chMid.after.rootAt, chMid.after.at, 'mid rootAt must track after.at');
  assert.deepEqual(chTop.after.rootAt, chTop.after.at, 'top rootAt must track after.at');
  assert.equal(chMid.after.snap?.on, 'base');
  assert.equal(chTop.after.snap?.on, 'mid');
  assert.equal(chTop.after.snap?.stud, 1);
  assert.equal(chTop.after.snap?.receptor, 0);

  replayGroupAndVerify(m, movePlusX);

  // Also verify ordinary physically-connected rigid group WITHOUT any explicit snap fields
  const mNoSnap = mkModel([
    { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' },
    { id: 'a', part: '3004', color: 4, at: [1, 3, 0], step: 2, module: 'stack', status: 'inferred' },
    { id: 'b', part: '3024', color: 14, at: [2, 6, 0], step: 2, module: 'stack', status: 'inferred' },
  ]);
  const rNoSnap = trialGroupCorrections(mNoSnap, catalog, [{ groupId: 'module:stack', memberIds: ['a', 'b'] }]);
  assert.equal(rNoSnap.ok, true);
  const moveNoSnap = rNoSnap.trials.find((t) => t.kind === 'move' && t.status === 'feasible'
    && t.changes.find((c) => c.partId === 'a').after.at[0] === 2);
  assert.ok(moveNoSnap, 'unsnapped physically connected rigid group must also move cleanly');
  assert.equal(moveNoSnap.changes.find((c) => c.partId === 'a').after.snap, undefined, 'must not fabricate snap on unsnapped member');
  replayGroupAndVerify(mNoSnap, moveNoSnap);
});

test('G02. positive 90-degree rotation of asymmetric 3-part nested-snap group (module & branch) + invariant member preserved in changes', () => {
  // 8x2 base; 3-part asymmetric nested snap chain: mid (2x2 plate 3022) <- slope (2x2 3039) <- tip (1x1 3024)
  // Plus implicit internal snap on tip to verify exact baseline resolution!
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const mid = snapPart(base, catalog.parts['3007'], 4, {
    id: 'mid', part: '3022', color: 72, module: 'turret', step: 2, status: 'inferred',
  }, catalog.parts['3022'], 0);
  mid.snap = { on: 'base', stud: 4, receptor: 0, rot: 0, up: '+y' };

  const slope = snapPart(mid, catalog.parts['3022'], 0, {
    id: 'slope', part: '3039', color: 4, module: 'turret', step: 2, status: 'inferred',
  }, catalog.parts['3039'], 0);
  slope.snap = { on: 'mid', stud: 0, receptor: 0, rot: 0, up: '+y' };

  const tip = snapPart(slope, catalog.parts['3039'], 1, {
    id: 'tip', part: '3024', color: 14, module: 'turret', step: 3, status: 'inferred',
  }, catalog.parts['3024'], 0);
  tip.snap = { on: 'slope' }; // implicit internal snap at nonzero stud index (stud 1)!

  const m = mkModel([base, mid, slope, tip], [{ n: 1, title: 'b' }, { n: 2, title: 'm' }, { n: 3, title: 't' }]);
  assert.equal(validate(m, catalog, STRICT_OPTS).ok, true);

  const r = trialGroupCorrections(m, catalog, [{ groupId: 'module:turret', memberIds: ['mid', 'slope', 'tip'] }], { maxTrials: 24 });
  assert.equal(r.ok, true);

  const rot90 = r.trials.find((t) => t.kind === 'rotate' && t.rotation === 90 && t.status === 'feasible');
  const rot180 = r.trials.find((t) => t.kind === 'rotate' && t.rotation === 180 && t.status === 'feasible');
  const rot270 = r.trials.find((t) => t.kind === 'rotate' && t.rotation === 270 && t.status === 'feasible');
  assert.ok(rot90, 'must find feasible 90-degree rotation of asymmetric turret');
  assert.ok(rot180, 'must find feasible 180-degree rotation of asymmetric turret');
  assert.ok(rot270, 'must find feasible 270-degree rotation of asymmetric turret');

  // Even if mid (2x2) stays at the exact same at=[2,3,0], it MUST still appear in changes with rot=90!
  const midChange = rot90.changes.find((c) => c.partId === 'mid');
  const slopeChange = rot90.changes.find((c) => c.partId === 'slope');
  const tipChange = rot90.changes.find((c) => c.partId === 'tip');
  assert.equal(midChange.after.rot, 90);
  assert.equal(midChange.after.snap?.rot, 90);
  assert.equal(slopeChange.after.rot, 90);
  assert.equal(slopeChange.after.snap?.rot, 90);
  assert.equal(slopeChange.after.snap?.stud, 0);
  assert.equal(tipChange.after.rot, 90);
  assert.equal(tipChange.after.snap?.on, 'slope');
  assert.equal(tipChange.after.snap?.stud, 1, 'implicit internal snap must resolve to exact stud 1, not stud 0');
  assert.equal(tipChange.after.snap?.rot, 90);

  for (const trial of [rot90, rot180, rot270]) {
    replayGroupAndVerify(m, trial);
  }

  // Same group requested via natural branch:<rootId> ID
  const rBranch = trialGroupCorrections(m, catalog, [{ groupId: 'branch:mid', source: 'branch', memberIds: ['mid', 'slope', 'tip'] }], { maxTrials: 6 });
  assert.equal(rBranch.ok, true);
  assert.ok(rBranch.trials.some((t) => t.groupId === 'branch:mid' && t.status === 'feasible'));
  replayGroupAndVerify(m, rBranch.trials.find((t) => t.status === 'feasible'));
});

test('G03. positive side-mounted rigid group on SNOT 11211 (move + 90-degree rotation around +z + snot=1 preservation)', () => {
  const base = { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const core = snapPart(base, catalog.parts['3001'], 3, {
    id: 'core', part: '11211', color: 72, rot: 0, up: '+y', step: 2, status: 'confirmed',
  }, catalog.parts['11211'], 0);
  core.snap = { on: 'base', stud: 3, receptor: 0 };

  const s0 = snapPart(core, catalog.parts['11211'], 2, {
    id: 's0', part: '3023', color: 4, module: 'side_panel', step: 3, status: 'inferred',
  }, catalog.parts['3023'], 0);
  s0.snap = { on: 'core', stud: 2, receptor: 0, rot: s0.rot, up: s0.up };

  // Second cladding layer with snot: 1 (at.z shifted by -0.4 so partCenter is identical to snot: 0!)
  const s1Raw = snapPart(s0, catalog.parts['3023'], 1, {
    id: 's1', part: '3024', color: 14, module: 'side_panel', step: 4, status: 'inferred',
  }, catalog.parts['3024'], 0);
  const s1 = {
    ...s1Raw,
    at: [s1Raw.at[0], s1Raw.at[1], Math.round((s1Raw.at[2] - 0.4) * 1e6) / 1e6],
    snot: 1,
    snap: { on: 's0', stud: 1, receptor: 0, rot: s1Raw.rot, up: s1Raw.up },
  };

  const m = mkModel([base, core, s0, s1], [
    { n: 1, title: 'base' }, { n: 2, title: 'core' }, { n: 3, title: 's0' }, { n: 4, title: 's1' },
  ]);
  assert.equal(validate(m, catalog, STRICT_OPTS).ok, true);

  const r = trialGroupCorrections(m, catalog, [{ groupId: 'module:side_panel', memberIds: ['s0', 's1'] }], { maxTrials: 24 });
  assert.equal(r.ok, true);

  const sideMove = r.trials.find((t) => t.kind === 'move' && t.status === 'feasible' && t.rotation === 0);
  const sideRot90 = r.trials.find((t) => t.kind === 'rotate' && t.status === 'feasible' && t.rotation === 90);
  assert.ok(sideMove, 'must find feasible side-mounted 1-stud move on 11211');
  assert.ok(sideRot90, 'must find feasible side-mounted 90-degree rotation around +z');
  assert.equal(sideRot90.rotationAxis, '+z');
  assert.equal(sideMove.changes.find((c) => c.partId === 's1').after.snot, 1, 'snot=1 must be preserved on side move');
  assert.equal(sideRot90.changes.find((c) => c.partId === 's1').after.snot, 1, 'snot=1 must be preserved on side rotation');

  replayGroupAndVerify(m, sideMove);
  replayGroupAndVerify(m, sideRot90);
});

test('G04. multi-support consistent move vs negative lost secondary support rejection', () => {
  // Baseplate 3007 (8x2 at [0,0,0]) holds two separate pillars:
  //   baseL (2x1 brick 3004 at [0,3,0]) and baseR (2x1 brick 3004 at [3,3,0])
  // Bridge group: legL (1x1 3005 at [0,6,0], snap on baseL) + legR (1x1 3005 at [3,6,0], snap on baseR)
  //               + span (4x1 plate 3710 at [0,9,0] connecting legL and legR rigidly!)
  // Moving bridge +1x keeps legL on baseL ([1,6,0]) AND legR on baseR ([4,6,0]) -> BOTH supports preserved (feasible)!
  // Moving bridge +2x or rotating -> legR falls off baseR -> lost secondary support (rejected)!
  const ground = { id: 'ground', part: '3007', color: 72, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const baseL = { id: 'baseL', part: '3004', color: 1, at: [0, 3, 0], step: 2, status: 'confirmed' };
  const baseR = { id: 'baseR', part: '3004', color: 1, at: [3, 3, 0], step: 2, status: 'confirmed' };
  const legL = snapPart(baseL, catalog.parts['3004'], 0, { id: 'legL', part: '3005', color: 4, module: 'bridge', step: 3, status: 'inferred' }, catalog.parts['3005'], 0);
  legL.snap = { on: 'baseL', stud: 0, receptor: 0 };
  const legR = snapPart(baseR, catalog.parts['3004'], 0, { id: 'legR', part: '3005', color: 4, module: 'bridge', step: 3, status: 'inferred' }, catalog.parts['3005'], 0);
  legR.snap = { on: 'baseR', stud: 0, receptor: 0 };
  const span = snapPart(legL, catalog.parts['3005'], 0, { id: 'span', part: '3710', color: 14, module: 'bridge', step: 4, status: 'inferred' }, catalog.parts['3710'], 0);
  span.snap = { on: 'legL', stud: 0, receptor: 0 };

  const mBoth = mkModel([ground, baseL, baseR, legL, legR, span], [
    { n: 1, title: 'g' }, { n: 2, title: 'p' }, { n: 3, title: 'legs' }, { n: 4, title: 'span' },
  ]);
  assert.equal(validate(mBoth, catalog, STRICT_OPTS).ok, true);

  const rBoth = trialGroupCorrections(mBoth, catalog, [{ groupId: 'module:bridge', memberIds: ['legL', 'legR', 'span'] }], { maxTrials: 24 });
  assert.equal(rBoth.ok, true);

  const consistentMove = rBoth.trials.find((t) => t.kind === 'move' && t.status === 'feasible'
    && t.changes.find((c) => c.partId === 'legL').after.at[0] === 1
    && t.changes.find((c) => c.partId === 'legR').after.at[0] === 4);
  assert.ok(consistentMove, 'multi-support +1x move keeping BOTH baseL & baseR must be feasible');
  assert.equal(consistentMove.changes.find((c) => c.partId === 'legL').after.snap?.stud, 1, 'legL boundary snap must re-resolve to stud 1');
  assert.equal(consistentMove.changes.find((c) => c.partId === 'legR').after.snap?.stud, 1, 'legR boundary snap must re-resolve to stud 1');
  replayGroupAndVerify(mBoth, consistentMove);

  // Now shrink baseR to a 1x1 brick (3005 at [3,3,0]) and remove legR.snap so legR is an unsnapped secondary support:
  // Moving bridge +1x keeps legL on baseL (2x1) while legR slides off baseR (1x1) -> MUST be rejected for lost secondary support!
  const baseR1 = { id: 'baseR', part: '3005', color: 1, at: [3, 3, 0], step: 2, status: 'confirmed' };
  const legRNoSnap = { id: 'legR', part: '3005', color: 4, at: [3, 6, 0], rot: 0, up: '+y', module: 'bridge', step: 3, status: 'inferred' };
  const mLost = mkModel([ground, baseL, baseR1, legL, legRNoSnap, span], [
    { n: 1, title: 'g' }, { n: 2, title: 'p' }, { n: 3, title: 'legs' }, { n: 4, title: 'span' },
  ]);
  assert.equal(validate(mLost, catalog, STRICT_OPTS).ok, true);

  const rLost = trialGroupCorrections(mLost, catalog, [{ groupId: 'module:bridge', memberIds: ['legL', 'legR', 'span'] }], { maxTrials: 24 });
  assert.equal(rLost.ok, true);
  const lostMove = rLost.trials.find((t) => t.kind === 'move'
    && t.changes.find((c) => c.partId === 'legL').after.at[0] === 1);
  assert.ok(lostMove, 'reachable +1x move off secondary support must be evaluated non-vacuously');
  assert.equal(lostMove.status, 'rejected');
  assert.match(lostMove.reasons.join(' '), /lost-external-support/);
  assert.equal(rLost.stats.byStatus.feasible, 0, 'no move/rotation can preserve lost secondary 1x1 support');
});

test('G05. negative forgery and malformed requests rejected fail-closed', () => {
  const m = mkModel([
    { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'a', part: '3004', color: 4, at: [0, 3, 0], step: 2, module: 'tower', snap: { on: 'base', stud: 0, receptor: 0 } },
    { id: 'b', part: '3024', color: 14, at: [1, 6, 0], step: 2, module: 'tower', snap: { on: 'a', stud: 1, receptor: 0 } },
    { id: 'c', part: '3024', color: 2, at: [0, 6, 0], step: 2, module: 'tower', snap: { on: 'a', stud: 0, receptor: 0 } },
    { id: 'other', part: '3005', color: 15, at: [7, 3, 0], step: 2 },
  ]);

  // 1) Forged arbitrary groupId prefix
  const rPrefix = trialGroupCorrections(m, catalog, [{ groupId: 'custom:tower', memberIds: ['a', 'b'] }]);
  assert.equal(rPrefix.ok, false);
  assert.equal(rPrefix.trials.length, 0);
  assert.ok(rPrefix.errors.some((e) => e.code === 'invalid-group-request'));

  // 2) Source disagrees with groupId prefix
  const rSource = trialGroupCorrections(m, catalog, [{ groupId: 'module:tower', source: 'branch', memberIds: ['a', 'b', 'c'] }]);
  assert.equal(rSource.ok, false);
  assert.equal(rSource.trials.length, 0);
  assert.ok(rSource.errors.some((e) => e.code === 'invalid-group-request'));

  // 3) Forged non-existent module
  const rGhost = trialGroupCorrections(m, catalog, [{ groupId: 'module:ghost', memberIds: ['a', 'b'] }]);
  assert.equal(rGhost.ok, false);
  assert.equal(rGhost.trials.length, 0);
  assert.ok(rGhost.errors.some((e) => e.code === 'forged-group-membership'));

  // 4) Forged partial module membership (omitting real member 'c'!)
  const rPartialMod = trialGroupCorrections(m, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'b'] }]);
  assert.equal(rPartialMod.ok, false);
  assert.equal(rPartialMod.trials.length, 0);
  assert.ok(rPartialMod.errors.some((e) => e.code === 'forged-group-membership'));

  // 5) Forged branch stuffing unrelated part 'other'
  const rStuffedBranch = trialGroupCorrections(m, catalog, [{ groupId: 'branch:a', memberIds: ['a', 'b', 'c', 'other'] }]);
  assert.equal(rStuffedBranch.ok, false);
  assert.equal(rStuffedBranch.trials.length, 0);
  assert.ok(rStuffedBranch.errors.some((e) => e.code === 'forged-group-membership'));

  // 6) Duplicate memberIds, unknown memberId, singleton, conflicting duplicate groupId, bad top-level args
  assert.equal(trialGroupCorrections(m, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'a', 'b'] }]).ok, false);
  assert.equal(trialGroupCorrections(m, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'no_such'] }]).ok, false);
  assert.equal(trialGroupCorrections(m, catalog, [{ groupId: 'module:tower', memberIds: ['a'] }]).ok, false);
  const rConflict = trialGroupCorrections(m, catalog, [
    { groupId: 'module:tower', memberIds: ['a', 'b', 'c'] },
    { groupId: 'module:tower', memberIds: ['a', 'b'] },
  ]);
  assert.equal(rConflict.ok, false);
  assert.ok(rConflict.errors.some((e) => e.code === 'conflicting-group-request'));

  assert.equal(trialGroupCorrections(null, catalog, []).ok, false);
  assert.equal(trialGroupCorrections(m, null, []).ok, false);
  assert.equal(trialGroupCorrections(m, catalog, 'bad').ok, false);
  assert.equal(trialGroupCorrections(m, catalog, [], null).ok, false);
  assert.equal(trialGroupCorrections(m, catalog, [], { observations: 'bad' }).ok, false);

  // 7) Model-sized group excluded (all parts in a single module)
  const mAll = mkModel([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1, module: 'whole' },
    { id: 'top', part: '3004', color: 4, at: [0, 3, 0], step: 2, module: 'whole' },
  ]);
  const rAll = trialGroupCorrections(mAll, catalog, [{ groupId: 'module:whole', memberIds: ['base', 'top'] }]);
  assert.equal(rAll.trials.length, 0);
  assert.ok(rAll.exclusions.some((e) => e.code === 'model-sized-group'));
});

test('G06. negative hidden hard locks (observations.lockedFacts, meta.manualLocks, confirmed status, request locked/selected=false)', () => {
  const m = mkModel([
    { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' },
    { id: 'a', part: '3004', color: 4, at: [1, 3, 0], step: 2, module: 'tower', status: 'inferred' },
    { id: 'b', part: '3024', color: 14, at: [2, 6, 0], step: 2, module: 'tower', status: 'inferred' },
  ]);

  // 1) Hidden lock ONLY in observations.lockedFacts (authority: 'user-confirmed'), while request lies locked: false!
  const obsLocked = {
    format: 'brickbuild-observations',
    lockedFacts: [{ key: 'part:b', authority: 'user-confirmed', partIds: ['b'] }],
  };
  const rObs = trialGroupCorrections(m, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'b'], locked: false, selected: true }], { observations: obsLocked });
  assert.equal(rObs.ok, true);
  assert.equal(rObs.trials.length, 0);
  assert.equal(rObs.stats.lockedExcluded, 1);
  assert.ok(rObs.exclusions.some((e) => e.groupId === 'module:tower' && e.code === 'group-locked' && e.partId === 'b'));

  // Non-user-confirmed fact in observations does NOT falsely lock
  const obsInferred = {
    format: 'brickbuild-observations',
    lockedFacts: [{ key: 'part:b', authority: 'inferred', partIds: ['b'] }],
  };
  const rObsInf = trialGroupCorrections(m, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'b'] }], { observations: obsInferred, maxTrials: 2 });
  assert.equal(rObsInf.ok, true);
  assert.ok(rObsInf.trials.some((t) => t.status === 'feasible'));

  // 2) Hidden lock in model.meta.manualLocks
  const mMetaLock = mkModel(JSON.parse(JSON.stringify(m.parts)), undefined, { meta: { manualLocks: ['a'] } });
  const rMeta = trialGroupCorrections(mMetaLock, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'b'], locked: false }]);
  assert.equal(rMeta.trials.length, 0);
  assert.ok(rMeta.exclusions.some((e) => e.code === 'group-locked' && e.partId === 'a'));

  // 3) Confirmed member status
  const mConf = mkModel([
    m.parts[0],
    m.parts[1],
    { ...m.parts[2], status: 'confirmed' },
  ]);
  const rConf = trialGroupCorrections(mConf, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'b'], locked: false }]);
  assert.equal(rConf.trials.length, 0);
  assert.ok(rConf.exclusions.some((e) => e.code === 'group-locked' && e.partId === 'b'));

  // 4) Request locked:true or selected:false
  const rReqLock = trialGroupCorrections(m, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'b'], locked: true }]);
  assert.equal(rReqLock.trials.length, 0);
  assert.ok(rReqLock.exclusions.some((e) => e.code === 'group-locked'));

  const rUnselected = trialGroupCorrections(m, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'b'], selected: false }]);
  assert.equal(rUnselected.trials.length, 0);
  assert.ok(rUnselected.exclusions.some((e) => e.code === 'group-not-selected'));
});

test('G07. negative partial child / external snap dependents & no split declared subassembly (vs complete subassembly allowed)', () => {
  // 1) External child extTip snaps onto module:tower member 'b'
  const mExtChild = mkModel([
    { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'a', part: '3004', color: 4, at: [1, 3, 0], step: 2, module: 'tower', snap: { on: 'base', stud: 2, receptor: 0 } },
    { id: 'b', part: '3024', color: 14, at: [2, 6, 0], step: 2, module: 'tower', snap: { on: 'a', stud: 1, receptor: 0 } },
    { id: 'extTip', part: '3024', color: 2, at: [2, 7, 0], step: 3, snap: { on: 'b', stud: 0, receptor: 0 } },
  ], [{ n: 1, title: 'b' }, { n: 2, title: 't' }, { n: 3, title: 'e' }]);
  const rExt = trialGroupCorrections(mExtChild, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'b'] }]);
  assert.equal(rExt.ok, true);
  assert.equal(rExt.trials.length, 0);
  assert.ok(rExt.exclusions.some((e) => e.code === 'incomplete-snap-descendants' && e.partId === 'extTip'));

  // 2) Partial branch:a omitting descendant extTip
  const rPartialBranch = trialGroupCorrections(mExtChild, catalog, [{ groupId: 'branch:a', memberIds: ['a', 'b'] }]);
  assert.equal(rPartialBranch.trials.length, 0);
  assert.ok(rPartialBranch.exclusions.some((e) => e.code === 'incomplete-snap-descendants' && e.partId === 'extTip'));

  // 3) Declared subassembly pod = [a, b, c]: splitting via branch:b ([b, c]) MUST be rejected, while full subassembly:pod succeeds!
  const mSub = mkModel([
    { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'a', part: '3004', color: 4, at: [1, 3, 0], step: 2, subassembly: 'pod', subassemblyAnchor: 'a', snap: { on: 'base', stud: 2, receptor: 0 } },
    { id: 'b', part: '3024', color: 14, at: [2, 6, 0], step: 2, subassembly: 'pod', subassemblyAnchor: 'a', snap: { on: 'a', stud: 1, receptor: 0 } },
    { id: 'c', part: '3024', color: 2, at: [2, 7, 0], step: 3, subassembly: 'pod', subassemblyAnchor: 'a', snap: { on: 'b', stud: 0, receptor: 0 } },
  ], [{ n: 1, title: 'b' }, { n: 2, title: 'p' }, { n: 3, title: 'c' }], {
    subassemblies: [{ id: 'pod', parts: ['a', 'b', 'c'], anchor: 'a' }],
  });
  assert.equal(validate(mSub, catalog, STRICT_OPTS).ok, true);

  const rSplit = trialGroupCorrections(mSub, catalog, [{ groupId: 'branch:b', memberIds: ['b', 'c'] }]);
  assert.equal(rSplit.ok, true);
  assert.equal(rSplit.trials.length, 0);
  assert.ok(rSplit.exclusions.some((e) => e.code === 'split-declared-subassembly'));

  const rWholeSub = trialGroupCorrections(mSub, catalog, [{ groupId: 'subassembly:pod', memberIds: ['a', 'b', 'c'] }], { maxTrials: 4 });
  assert.equal(rWholeSub.ok, true);
  assert.ok(rWholeSub.trials.some((t) => t.status === 'feasible'), 'complete non-angled declared subassembly should move together');
  replayGroupAndVerify(mSub, rWholeSub.trials.find((t) => t.status === 'feasible'));
});

test('G08. negative missing connector, internal disconnection (via external base or non-rigid joint), and broken baseline snap', () => {
  // 1) Two disconnected towers sharing module='split_mod' (only linked through external base!)
  const mSplit = mkModel([
    { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'l1', part: '3005', color: 4, at: [0, 3, 0], step: 2, module: 'split_mod' },
    { id: 'r1', part: '3005', color: 14, at: [5, 3, 0], step: 2, module: 'split_mod' },
  ]);
  const rSplit = trialGroupCorrections(mSplit, catalog, [{ groupId: 'module:split_mod', memberIds: ['l1', 'r1'] }]);
  assert.equal(rSplit.ok, true);
  assert.equal(rSplit.trials.length, 0);
  assert.ok(rSplit.exclusions.some((e) => e.code === 'group-not-rigidly-connected'));

  // 2) Bar-clip-only external attachment (no rigid stud-antistud external anchor!)
  const baseBar = { id: 'bar', part: '48336', color: 72, at: [0, 0, 0], step: 1 };
  const clipRecs = partConnectors({ id: 'c', part: '63868', at: [0, 0, 0], up: '+y', rot: 0 }, catalog.parts['63868']).receptors;
  const clipIdx = clipRecs.findIndex((x) => x.kind === 'clip');
  const clip = snapPart(baseBar, catalog.parts['48336'], 2, { id: 'clip', part: '63868', color: 4, up: '+y', rot: 180, module: 'flap', step: 2 }, catalog.parts['63868'], clipIdx, { along: 0.5 });
  clip.snap = { on: 'bar', stud: 2, receptor: clipIdx, rot: 180, up: '+y', along: 0.5 };
  const cap = snapPart(clip, catalog.parts['63868'], 0, { id: 'cap', part: '3024', color: 14, module: 'flap', step: 2 }, catalog.parts['3024'], 0);
  cap.snap = { on: 'clip', stud: 0, receptor: 0 };
  const mBarOnly = mkModel([baseBar, clip, cap]);
  assert.equal(validate(mBarOnly, catalog, STRICT_OPTS).ok, true);
  const rBarOnly = trialGroupCorrections(mBarOnly, catalog, [{ groupId: 'module:flap', memberIds: ['clip', 'cap'] }]);
  assert.equal(rBarOnly.ok, true);
  assert.equal(rBarOnly.trials.length, 0);
  assert.ok(rBarOnly.exclusions.some((e) => e.code === 'unsupported-boundary-snap-connector' || e.code === 'no-rigid-external-anchor'));

  // 3) Non-rigid internal connection only (bar + clip inside module, no stud-antistud clutch between them)
  const barOnBase = { id: 'bar', part: '48336', color: 72, at: [0, 3, 1], step: 2, module: 'hinged_pair' };
  const clipOnBar = snapPart(barOnBase, catalog.parts['48336'], 2, { id: 'clip', part: '63868', color: 4, up: '+y', rot: 180, module: 'hinged_pair', step: 2 }, catalog.parts['63868'], clipIdx, { along: 0.5 });
  const mNonRigidInt = mkModel([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    barOnBase,
    clipOnBar,
  ]);
  assert.equal(validate(mNonRigidInt, catalog, STRICT_OPTS).ok, true);
  const rNonRigidInt = trialGroupCorrections(mNonRigidInt, catalog, [{ groupId: 'module:hinged_pair', memberIds: ['bar', 'clip'] }]);
  assert.equal(rNonRigidInt.ok, true);
  assert.equal(rNonRigidInt.trials.length, 0);
  assert.ok(rNonRigidInt.exclusions.some((e) => e.code === 'group-not-rigidly-connected'));

  // 4) Broken baseline snap index on member
  const mBrokenSnap = mkModel([
    { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'a', part: '3004', color: 4, at: [1, 3, 0], step: 2, module: 'tower', snap: { on: 'base', stud: 99, receptor: 0 } },
    { id: 'b', part: '3024', color: 14, at: [2, 6, 0], step: 2, module: 'tower' },
  ]);
  assert.equal(validate(mBrokenSnap, catalog, STRICT_OPTS).ok, true);
  const rBrokenSnap = trialGroupCorrections(mBrokenSnap, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'b'] }]);
  assert.equal(rBrokenSnap.ok, true);
  assert.equal(rBrokenSnap.trials.length, 0);
  assert.ok(rBrokenSnap.exclusions.some((e) => e.code === 'baseline-snap-index-broken'));
});

test('G09. negative mechanism member, angled restAngle subassembly, explicit model.mounts, and standalone p.mount', () => {
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1 };
  const a = { id: 'a', part: '3004', color: 4, at: [1, 3, 0], step: 2, module: 'pod', snap: { on: 'base', stud: 2, receptor: 0 } };
  const b = { id: 'b', part: '3024', color: 14, at: [2, 6, 0], step: 2, module: 'pod', snap: { on: 'a', stud: 1, receptor: 0 } };

  // 1) Mechanism member excluded
  const mMech = mkModel([base, a, b], undefined, {
    mechanisms: [{ id: 'hatch', type: 'removable', parts: ['a', 'b'], offset: [0, 3, 0], evidence: ['p1'] }],
  });
  assert.equal(validate(mMech, catalog, STRICT_OPTS).ok, true);
  const rMech = trialGroupCorrections(mMech, catalog, [{ groupId: 'module:pod', memberIds: ['a', 'b'] }]);
  assert.equal(rMech.ok, true);
  assert.equal(rMech.trials.length, 0);
  assert.ok(rMech.exclusions.some((e) => e.code === 'mechanism-member-excluded'));

  // 2) Angled subassembly (restAngle != 0) excluded (bar at front edge z=1, tilted upward clear of base)
  const clipIdxG09 = partConnectors({ id: 'c', part: '63868', at: [0, 0, 0], up: '+y', rot: 0 }, catalog.parts['63868']).receptors.findIndex((x) => x.kind === 'clip');
  const barG09 = { id: 'bar', part: '48336', color: 72, at: [0, 3, 1], step: 2 };
  const aTilted = snapPart(barG09, catalog.parts['48336'], 2, { id: 'a', part: '63868', color: 4, up: '+y', rot: 180, subassembly: 'tilted', subassemblyAnchor: 'a', step: 2 }, catalog.parts['63868'], clipIdxG09, { along: 0.5 });
  const bTilted = snapPart(aTilted, catalog.parts['63868'], 0, { id: 'b', part: '3024', color: 14, subassembly: 'tilted', subassemblyAnchor: 'a', step: 2 }, catalog.parts['3024'], 0);
  const barPos = partConnectors(barG09, catalog.parts['48336']).studs[2].pos;
  const mAngled = mkModel([base, barG09, aTilted, bTilted], undefined, {
    subassemblies: [{ id: 'tilted', parts: ['a', 'b'], pivot: barPos, axis: [-1, 0, 0], restAngle: 20 }],
  });
  assert.equal(validate(mAngled, catalog, STRICT_OPTS).ok, true);
  const rAngled = trialGroupCorrections(mAngled, catalog, [{ groupId: 'subassembly:tilted', memberIds: ['a', 'b'] }]);
  assert.equal(rAngled.ok, true);
  assert.equal(rAngled.trials.length, 0);
  assert.ok(rAngled.exclusions.some((e) => e.code === 'angled-subassembly-excluded'));

  // 3) Explicit model.mounts system excluded
  const mMounts = mkModel([
    base,
    { ...a, subassembly: 'mounted_pod', subassemblyAnchor: 'a' },
    { ...b, subassembly: 'mounted_pod', subassemblyAnchor: 'a' },
  ], undefined, {
    mounts: [{ id: 'mounted_pod', on: 'base', stud: 2, anchor: 'a', anchorReceptor: 0, rot: 0 }],
  });
  assert.equal(validate(mMounts, catalog, STRICT_OPTS).ok, true);
  const rMounts = trialGroupCorrections(mMounts, catalog, [{ groupId: 'subassembly:mounted_pod', memberIds: ['a', 'b'] }]);
  assert.equal(rMounts.ok, true);
  assert.equal(rMounts.trials.length, 0);
  assert.ok(rMounts.exclusions.some((e) => e.code === 'explicit-assembly-mount-excluded'));

  // 4) Standalone p.mount that does NOT match p.snap.on excluded
  const mStandaloneMount = mkModel([
    base,
    { id: 'a', part: '3004', color: 4, at: [1, 3, 0], step: 2, module: 'pod', mount: 'base' },
    { id: 'b', part: '3024', color: 14, at: [2, 6, 0], step: 2, module: 'pod' },
  ]);
  assert.equal(validate(mStandaloneMount, catalog, STRICT_OPTS).ok, true);
  const rStandaloneMount = trialGroupCorrections(mStandaloneMount, catalog, [{ groupId: 'module:pod', memberIds: ['a', 'b'] }]);
  assert.equal(rStandaloneMount.ok, true);
  assert.equal(rStandaloneMount.trials.length, 0);
  assert.ok(rStandaloneMount.exclusions.some((e) => e.code === 'explicit-mount-dependency'));
});

test('G10. non-vacuous static overlap rejection and asymmetric allowCollision must never mask new collisions', () => {
  // Base 3007 (8x2 at [0,0,0]); tower [a (3004 at [2,3,0]), b (3024 at [3,6,0])]; obstacle (3005 at [4,3,0])
  // Moving tower +1x puts 'a' at [3,3,0]..[4,3,0] -> collides with obstacle at [4,3,0]!
  // Moving tower -1x puts 'a' at [1,3,0] -> clear and feasible!
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const a = snapPart(base, catalog.parts['3007'], 4, { id: 'a', part: '3004', color: 4, module: 'tower', step: 2, status: 'inferred' }, catalog.parts['3004'], 0);
  a.snap = { on: 'base', stud: 4, receptor: 0 };
  const b = snapPart(a, catalog.parts['3004'], 1, { id: 'b', part: '3024', color: 14, module: 'tower', step: 2, status: 'inferred' }, catalog.parts['3024'], 0);
  b.snap = { on: 'a', stud: 1, receptor: 0 };
  const obstacle = { id: 'obstacle', part: '3005', color: 72, at: [4, 3, 0], step: 2, status: 'confirmed' };

  const mOverlap = mkModel([base, a, b, obstacle]);
  assert.equal(validate(mOverlap, catalog, STRICT_OPTS).ok, true);

  const rOverlap = trialGroupCorrections(mOverlap, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'b'] }], { maxTrials: 40 });
  assert.equal(rOverlap.ok, true);
  const hitTrial = rOverlap.trials.find((t) => t.kind === 'move' && t.changes.find((c) => c.partId === 'a').after.at[0] === 3 && t.changes.find((c) => c.partId === 'a').after.at[2] === 0);
  assert.ok(hitTrial, 'colliding +1x move must be evaluated non-vacuously');
  assert.equal(hitTrial.status, 'rejected');
  assert.match(hitTrial.reasons.join(' '), /overlap/);

  const clearTrial = rOverlap.trials.find((t) => t.kind === 'move' && t.status === 'feasible' && t.changes.find((c) => c.partId === 'a').after.at[0] === 1);
  assert.ok(clearTrial, 'clear -1x move must remain feasible');
  replayGroupAndVerify(mOverlap, clearTrial);

  // Asymmetric allowCollision: [['obstacle', 'a']] MUST NOT excuse moving 'a' into 'obstacle'!
  const mAllow = mkModel([base, a, b, obstacle], undefined, {
    meta: { allowCollision: [['obstacle', 'a']] },
  });
  assert.equal(validate(mAllow, catalog, STRICT_OPTS).ok, true);
  const rAllow = trialGroupCorrections(mAllow, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'b'] }], { maxTrials: 40 });
  assert.equal(rAllow.ok, true);
  const allowHit = rAllow.trials.find((t) => t.kind === 'move' && t.changes.find((c) => c.partId === 'a').after.at[0] === 3 && t.changes.find((c) => c.partId === 'a').after.at[2] === 0);
  assert.ok(allowHit, 'allowCollision-declared +1x move must be evaluated non-vacuously');
  assert.equal(allowHit.status, 'rejected');
  assert.match(allowHit.reasons.join(' '), /unsafe-collision-exclusion/);
});

test('G11. non-vacuous actual swept path collision from unrelated moving mechanism (removable slide + real bar-clip hinge)', () => {
  // Base 3007 (8x2 at [0,0,0]).
  // Unrelated removable hatch at [0,3,0] (1x1 brick 3005) slides along +x with offset: [3, 0, 0] (sweeps x=[0..4], y=[3..6], z=[0..1])!
  // Tower [a (1x2 brick 3004 at [4,3,0]), b (1x1 plate 3024 at [5,6,0])] starts at x=[4..6], CLEAR of hatch sweep [0..4]!
  // Moving tower -1x to [3,3,0] has ZERO static collision with hatch at [0,3,0], YET blocks hatch's swept path!
  // Moving tower +1x to [5,3,0] stays clear and MUST be feasible!
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const hatch = { id: 'hatch', part: '3005', color: 2, at: [0, 3, 0], step: 2, status: 'confirmed' };
  const a = snapPart(base, catalog.parts['3007'], 8, { id: 'a', part: '3004', color: 4, module: 'tower', step: 2, status: 'inferred' }, catalog.parts['3004'], 0);
  a.snap = { on: 'base', stud: 8, receptor: 0 };
  const b = snapPart(a, catalog.parts['3004'], 1, { id: 'b', part: '3024', color: 14, module: 'tower', step: 2, status: 'inferred' }, catalog.parts['3024'], 0);
  b.snap = { on: 'a', stud: 1, receptor: 0 };

  const mMechSweep = mkModel([base, hatch, a, b], [{ n: 1, title: 'b' }, { n: 2, title: 'u' }], {
    mechanisms: [{ id: 'drawer', type: 'removable', parts: ['hatch'], offset: [3, 0, 0], evidence: ['open-photo'] }],
  });
  const baseReport = validate(mMechSweep, catalog, STRICT_OPTS);
  assert.equal(baseReport.ok, true, `baseline mech model must validate cleanly: ${JSON.stringify(baseReport.errors)}`);
  assert.deepEqual(baseReport.warnings, []);

  const rSweep = trialGroupCorrections(mMechSweep, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'b'] }], { maxTrials: 40 });
  assert.equal(rSweep.ok, true);

  const blockedBySweep = rSweep.trials.find((t) => t.kind === 'move'
    && t.changes.find((c) => c.partId === 'a').after.at[0] === 3
    && t.changes.find((c) => c.partId === 'a').after.at[2] === 0);
  assert.ok(blockedBySweep, '-1x move into unrelated mechanism swept path must be evaluated non-vacuously');
  assert.equal(blockedBySweep.status, 'rejected');
  assert.match(blockedBySweep.reasons.join(' '), /new-structural-error:mech-collision/);

  const clearOfSweep = rSweep.trials.find((t) => t.kind === 'move'
    && t.status === 'feasible'
    && t.changes.find((c) => c.partId === 'a').after.at[0] === 5
    && t.changes.find((c) => c.partId === 'a').after.at[2] === 0);
  assert.ok(clearOfSweep, '+1x move away from mechanism swept path must be feasible');
  replayGroupAndVerify(mMechSweep, clearOfSweep);

  // Also test a REAL rotational hinge mechanism (bar 48336 + clip 63868 + arm 3001 swinging 0..150 deg around -x):
  // hArm2 starts at x=[2..6], z=[3..5], y=[4..7] (outside base); swinging 0..150 deg around axis [-1,0,0] at z=2.5
  // sweeps UP (+y) and BACK (-z) over x=[2..6], z=[0..2], y=[4..12]!
  // Tower [ta, tb] sits at x=[6..8], z=[0..1], y=[3..9] (clear at baseline!), and moving -1x to x=[5..7] enters the
  // rotational hinge's swept arc WITHOUT static collision -> MUST be rejected with mech-clearance!
  const hBase = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const clipIdx = partConnectors({ id: 'c', part: '63868', at: [0, 0, 0], up: '+y', rot: 0 }, catalog.parts['63868']).receptors.findIndex((x) => x.kind === 'clip');
  const hBar2 = { id: 'hbar', part: '48336', color: 72, at: [1, 3, 1], rot: 0, up: '+y', step: 2, status: 'confirmed' };
  const hFlap2 = snapPart(hBar2, catalog.parts['48336'], 2, { id: 'flap', part: '63868', color: 2, up: '+y', rot: 180, step: 2, status: 'confirmed' }, catalog.parts['63868'], clipIdx, { along: 0.5 });
  const hArm2 = snapPart(hFlap2, catalog.parts['63868'], 0, { id: 'arm', part: '3001', color: 2, up: '+y', rot: 0, step: 2, status: 'confirmed' }, catalog.parts['3001'], 0);
  const tA2 = snapPart(hBase, catalog.parts['3007'], 12, { id: 'ta', part: '3004', color: 4, module: 'tower', step: 2, status: 'inferred' }, catalog.parts['3004'], 0);
  tA2.snap = { on: 'base', stud: 12, receptor: 0 };
  const tB2 = snapPart(tA2, catalog.parts['3004'], 0, { id: 'tb', part: '3005', color: 14, module: 'tower', step: 2, status: 'inferred' }, catalog.parts['3005'], 0);
  tB2.snap = { on: 'ta', stud: 0, receptor: 0 };
  const barPivot2 = partConnectors(hBar2, catalog.parts['48336']).studs[2].pos;
  const mHinge = mkModel([hBase, hBar2, hFlap2, hArm2, tA2, tB2], [{ n: 1, title: 'b' }, { n: 2, title: 'u' }], {
    mechanisms: [{ id: 'lid', type: 'hinge', parts: ['flap', 'arm'], pivot: barPivot2, axis: [-1, 0, 0], range: [0, 150], evidence: ['open-photo'] }],
  });
  const hingeBaseReport = validate(mHinge, catalog, STRICT_OPTS);
  assert.equal(hingeBaseReport.ok, true, `baseline hinge model must validate cleanly: ${JSON.stringify(hingeBaseReport.errors)}`);
  const rHinge = trialGroupCorrections(mHinge, catalog, [{ groupId: 'module:tower', memberIds: ['ta', 'tb'] }], { maxTrials: 40 });
  assert.equal(rHinge.ok, true);
  const hingeBlocked = rHinge.trials.find((t) => t.kind === 'move'
    && t.changes.find((c) => c.partId === 'ta').after.at[0] === 5
    && t.changes.find((c) => c.partId === 'ta').after.at[2] === 0);
  assert.ok(hingeBlocked, '-1x move into rotational hinge swept arc must be evaluated non-vacuously');
  assert.equal(hingeBlocked.status, 'rejected');
  assert.match(hingeBlocked.reasons.join(' '), /new-structural-error:mech-clearance/);
});

test('G12. negative invalid replay: preexisting baseline recompute error & external parent recompute drift fail closed', () => {
  // 1) Preexisting broken snap on unrelated part 'brokenOther' -> baseline passes validate, throws in recompute!
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1 };
  const a = snapPart(base, catalog.parts['3007'], 2, { id: 'a', part: '3004', color: 4, module: 'tower', step: 2 }, catalog.parts['3004'], 0);
  a.snap = { on: 'base', stud: 2, receptor: 0 };
  const b = snapPart(a, catalog.parts['3004'], 1, { id: 'b', part: '3024', color: 14, module: 'tower', step: 2 }, catalog.parts['3024'], 0);
  b.snap = { on: 'a', stud: 1, receptor: 0 };
  const brokenOther = { id: 'brokenOther', part: '3005', color: 72, at: [7, 3, 0], step: 2, snap: { on: 'base', stud: 999, receptor: 0 } };

  const mBrokenRecomp = mkModel([base, a, b, brokenOther]);
  assert.equal(validate(mBrokenRecomp, catalog, STRICT_OPTS).ok, true);
  assert.throws(() => recompute(JSON.parse(JSON.stringify(mBrokenRecomp)), catalog), /#999/);

  const rBroken = trialGroupCorrections(mBrokenRecomp, catalog, [{ groupId: 'module:tower', memberIds: ['a', 'b'] }], { maxTrials: 4 });
  assert.equal(rBroken.ok, true);
  assert.ok(rBroken.warnings.some((w) => w.code === 'baseline-recompute-failed'));
  assert.equal(rBroken.stats.byStatus.feasible, 0, 'must never return feasible when full recompute fails');
  assert.ok(rBroken.trials.length > 0);
  for (const t of rBroken.trials) {
    assert.equal(t.status, 'unverified');
    assert.match(t.reasons.join(' '), /baseline-recompute-failed/);
  }

  // 2) External parent 'midParent' has inconsistent snap (at=[1,3,0] while snap points to stud 1 = [0,3,1]),
  // so recompute shifts midParent and drags the group away from after!
  const bBase = { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 };
  const midParent = { id: 'midParent', part: '3001', color: 72, at: [1, 3, 0], step: 2, snap: { on: 'base', stud: 1, receptor: 0 } };
  const g1 = snapPart(midParent, catalog.parts['3001'], 0, { id: 'g1', part: '3004', color: 4, module: 'tower', step: 3 }, catalog.parts['3004'], 0);
  g1.snap = { on: 'midParent', stud: 0, receptor: 0 };
  const g2 = snapPart(g1, catalog.parts['3004'], 1, { id: 'g2', part: '3024', color: 14, module: 'tower', step: 3 }, catalog.parts['3024'], 0);
  g2.snap = { on: 'g1', stud: 1, receptor: 0 };
  const mDrift = mkModel([bBase, midParent, g1, g2], [{ n: 1, title: 'b' }, { n: 2, title: 'm' }, { n: 3, title: 'g' }]);
  assert.equal(validate(mDrift, catalog, STRICT_OPTS).ok, true);
  const rDrift = trialGroupCorrections(mDrift, catalog, [{ groupId: 'module:tower', memberIds: ['g1', 'g2'] }], { maxTrials: 4 });
  assert.equal(rDrift.stats.byStatus.feasible, 0, 'drifting parent recompute must never pass as feasible');
  assert.ok(rDrift.trials.every((t) => t.status === 'rejected' && /recompute-geometry-drift/.test(t.reasons.join(' '))));
});

test('G13. zero/invalid limits, round-robin fairness, no pseudo-unique variants, symmetry no-op filter, determinism, and zero mutation', () => {
  // Two independent rigid towers on 8x2 base
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const l1 = snapPart(base, catalog.parts['3007'], 0, { id: 'l1', part: '3004', color: 4, module: 'left', step: 2 }, catalog.parts['3004'], 0);
  l1.snap = { on: 'base', stud: 0, receptor: 0 };
  const l2 = snapPart(l1, catalog.parts['3004'], 1, { id: 'l2', part: '3024', color: 14, module: 'left', step: 2 }, catalog.parts['3024'], 0);
  l2.snap = { on: 'l1', stud: 1, receptor: 0 };

  const r1 = snapPart(base, catalog.parts['3007'], 10, { id: 'r1', part: '3004', color: 2, module: 'right', step: 2 }, catalog.parts['3004'], 0);
  r1.snap = { on: 'base', stud: 10, receptor: 0 };
  const r2 = snapPart(r1, catalog.parts['3004'], 1, { id: 'r2', part: '3024', color: 15, module: 'right', step: 2 }, catalog.parts['3024'], 0);
  r2.snap = { on: 'r1', stud: 1, receptor: 0 };

  const m = mkModel([base, l1, l2, r1, r2]);
  const reqs = [
    { groupId: 'module:left', memberIds: ['l1', 'l2'] },
    { groupId: 'module:right', memberIds: ['r1', 'r2'] },
  ];
  const obs = { format: 'brickbuild-observations', lockedFacts: [] };
  const snapshot = JSON.stringify({ m, catalog, reqs, obs });

  // 1) maxTrials = 0 -> 0 trials, truncated > 0, warning emitted
  const rZero = trialGroupCorrections(m, catalog, reqs, { maxTrials: 0, observations: obs });
  assert.equal(rZero.ok, true);
  assert.equal(rZero.trials.length, 0);
  assert.equal(rZero.stats.evaluated, 0);
  assert.equal(rZero.stats.budget, 0);
  assert.ok(rZero.stats.truncated > 0);
  assert.ok(rZero.warnings.some((w) => w.code === 'trial-budget-zero'));

  // 2) Invalid maxTrials fail closed
  for (const bad of [-1, 101, 1.5, '5', NaN, null]) {
    const rBad = trialGroupCorrections(m, catalog, reqs, { maxTrials: bad });
    assert.equal(rBad.ok, false, `maxTrials=${String(bad)} must fail closed`);
    assert.equal(rBad.trials.length, 0);
    assert.equal(rBad.stats.evaluated, 0);
    assert.ok(rBad.errors.some((e) => e.code === 'invalid-max-trials'));
  }

  // 3) Fair round-robin across groups with maxTrials=2
  const rFair2 = trialGroupCorrections(m, catalog, reqs, { maxTrials: 2, observations: obs });
  assert.equal(rFair2.ok, true);
  assert.equal(rFair2.stats.evaluated, 2);
  assert.ok(rFair2.stats.truncated > 0);
  assert.deepEqual(rFair2.trials.map((t) => t.groupId), ['module:left', 'module:right']);

  // 4) Fair round-robin across kinds (move, rotate, combined) for single group with maxTrials=3
  const rKind3 = trialGroupCorrections(m, catalog, [reqs[0]], { maxTrials: 3, observations: obs });
  assert.equal(rKind3.stats.evaluated, 3);
  const kinds = rKind3.trials.map((t) => t.kind);
  assert.ok(kinds.includes('move') && kinds.includes('rotate') && kinds.includes('combined'),
    `expected move, rotate, combined in tight budget=3, got ${JSON.stringify(kinds)}`);

  // 5) No pseudo-unique connector-index variants: every trial for module:left has distinct 3D boxes across members
  const rAllLeft = trialGroupCorrections(m, catalog, [reqs[0]], { maxTrials: 40 });
  const seenPoseSigs = new Set();
  for (const t of rAllLeft.trials) {
    const sig = JSON.stringify(t.changes.map((c) => [c.partId, boxSig({ ...m.parts.find((p) => p.id === c.partId), ...c.after }, catalog.parts[c.after.part])]));
    assert.equal(seenPoseSigs.has(sig), false, `pseudo-unique duplicate detected in ${t.trialId}`);
    seenPoseSigs.add(sig);
  }
  assert.ok(rAllLeft.stats.duplicates > 0, 'connector-index duplicates should be deduplicated before budget');

  // 6) Symmetric 2-part 1x1 stack on 1x1 base: 90/180/270 rotations are pure no-ops -> 0 budget spent!
  const mSym = mkModel([
    { id: 'base', part: '3005', color: 1, at: [0, 0, 0], step: 1 },
    { id: 's1', part: '3005', color: 4, at: [0, 3, 0], step: 2, module: 'sym', snap: { on: 'base', stud: 0, receptor: 0 } },
    { id: 's2', part: '3005', color: 14, at: [0, 6, 0], step: 2, module: 'sym', snap: { on: 's1', stud: 0, receptor: 0 } },
  ]);
  const rSym = trialGroupCorrections(mSym, catalog, [{ groupId: 'module:sym', memberIds: ['s1', 's2'] }]);
  assert.equal(rSym.ok, true);
  assert.equal(rSym.stats.evaluated, 0, 'symmetric stack rotations must not waste budget');
  assert.ok(rSym.stats.noOps >= 3, '90/180/270 symmetric rotations filtered as noOps');
  assert.equal(rSym.trials.length, 0);

  // 7) Byte-identical determinism & zero mutation & no leaked patched model
  const runA = trialGroupCorrections(m, catalog, reqs, { maxTrials: 8, observations: obs });
  const runB = trialGroupCorrections(m, catalog, reqs, { maxTrials: 8, observations: obs });
  assert.deepEqual(runA, runB, 'repeated calls must be byte-identical');
  assert.equal(JSON.stringify({ m, catalog, reqs, obs }), snapshot, 'inputs must never be mutated');
  assert.equal(runA.stats.changedModelParts, 0);
  assert.equal('model' in runA || 'patched' in runA, false);
});

test('G14. positive under-mounted (under:true) hanging rigid group move and 90-degree rotation with full recompute replay', () => {
  const pillar = { id: 'pillar', part: '3001', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const pillar2 = { id: 'pillar2', part: '3001', color: 1, at: [0, 3, 0], step: 1, status: 'confirmed' };
  const beam = { id: 'beam', part: '3007', color: 72, at: [0, 6, 0], step: 2, status: 'confirmed' };
  const hangA = snapPart(beam, catalog.parts['3007'], 10, {
    id: 'hangA', part: '3004', color: 4, module: 'underpod', step: 3, status: 'inferred',
  }, catalog.parts['3004'], 0, { under: true });
  hangA.snap = { on: 'beam', stud: 10, receptor: 0, under: true };
  const hangB = snapPart(hangA, catalog.parts['3004'], 1, {
    id: 'hangB', part: '3024', color: 14, module: 'underpod', step: 3, status: 'inferred',
  }, catalog.parts['3024'], 0, { under: true });
  hangB.snap = { on: 'hangA', stud: 1, receptor: 0, under: true };

  const mUnder = mkModel([pillar, pillar2, beam, hangA, hangB], [
    { n: 1, title: 'p' }, { n: 2, title: 'b' }, { n: 3, title: 'h' },
  ]);
  assert.equal(validate(mUnder, catalog, STRICT_OPTS).ok, true);

  const rUnder = trialGroupCorrections(mUnder, catalog, [{ groupId: 'module:underpod', memberIds: ['hangA', 'hangB'] }], { maxTrials: 12 });
  assert.equal(rUnder.ok, true);
  const uMove = rUnder.trials.find((t) => t.kind === 'move' && t.status === 'feasible' && t.anchor.under === true);
  const uRot90 = rUnder.trials.find((t) => t.kind === 'rotate' && t.rotation === 90 && t.status === 'feasible' && t.anchor.under === true);
  assert.ok(uMove, 'must find feasible under:true hanging group move');
  assert.ok(uRot90, 'must find feasible under:true hanging group 90-degree rotation');
  replayGroupAndVerify(mUnder, uMove);
  replayGroupAndVerify(mUnder, uRot90);
});

test('G15. recursive parent-module membership (direct + p.module/p.group + nested children), forged partial/unknown/cycle rejection, and field-only preservation', () => {
  // Base 3007 (8x2); nested parent module 'turret':
  //   - turret: direct m.parts = ['p0']
  //   - child 'barrel' (parent: 'turret'): p.module = 'barrel' on 'p1'
  //   - grandchild 'tip' (parent: 'barrel'): p.group = 'tip' on 'p2'
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const p0 = snapPart(base, catalog.parts['3007'], 4, {
    id: 'p0', part: '3022', color: 72, step: 2, status: 'inferred',
  }, catalog.parts['3022'], 0);
  p0.snap = { on: 'base', stud: 4, receptor: 0, rot: 0, up: '+y' };

  const p1 = snapPart(p0, catalog.parts['3022'], 0, {
    id: 'p1', part: '3039', color: 4, module: 'barrel', step: 2, status: 'inferred',
  }, catalog.parts['3039'], 0);
  p1.snap = { on: 'p0', stud: 0, receptor: 0, rot: 0, up: '+y' };

  const p2 = snapPart(p1, catalog.parts['3039'], 1, {
    id: 'p2', part: '3024', color: 14, group: 'tip', step: 3, status: 'inferred',
  }, catalog.parts['3024'], 0);
  p2.snap = { on: 'p1', stud: 1, receptor: 0, rot: 0, up: '+y' };

  const mNested = mkModel([base, p0, p1, p2], [{ n: 1, title: 'b' }, { n: 2, title: 'm' }, { n: 3, title: 't' }], {
    modules: [
      { id: 'turret', parts: ['p0'] },
      { id: 'barrel', parent: 'turret' },
      { id: 'tip', parent: 'barrel' },
    ],
  });
  assert.equal(validate(mNested, catalog, STRICT_OPTS).ok, true);

  // 1) Legal complete parent module trial succeeds and replays cleanly
  const rParent = trialGroupCorrections(mNested, catalog, [{ groupId: 'module:turret', memberIds: ['p0', 'p1', 'p2'] }], { maxTrials: 12 });
  assert.equal(rParent.ok, true);
  assert.deepEqual(rParent.errors, []);
  const parentMove = rParent.trials.find((t) => t.kind === 'move' && t.status === 'feasible');
  const parentRot90 = rParent.trials.find((t) => t.kind === 'rotate' && t.rotation === 90 && t.status === 'feasible');
  assert.ok(parentMove, 'complete nested parent module must find feasible move');
  assert.ok(parentRot90, 'complete nested parent module must find feasible 90-degree rotation');
  replayGroupAndVerify(mNested, parentMove);
  replayGroupAndVerify(mNested, parentRot90);

  // 1b) Parent module with NO direct parts (all members strictly from child modules) also resolves completely
  const mContainerParent = mkModel([base, p0, p1, p2], [{ n: 1, title: 'b' }, { n: 2, title: 'm' }, { n: 3, title: 't' }], {
    modules: [
      { id: 'upper_assembly' },
      { id: 'turret', parent: 'upper_assembly', parts: ['p0'] },
      { id: 'barrel', parent: 'turret' },
      { id: 'tip', parent: 'barrel' },
    ],
  });
  assert.equal(validate(mContainerParent, catalog, STRICT_OPTS).ok, true);
  const rContainer = trialGroupCorrections(mContainerParent, catalog, [{ groupId: 'module:upper_assembly', memberIds: ['p0', 'p1', 'p2'] }], { maxTrials: 6 });
  assert.equal(rContainer.ok, true);
  assert.ok(rContainer.trials.some((t) => t.status === 'feasible'));

  // 2) Child module 'barrel' resolves [p1, p2] recursively (also legal when requested with full recursive members)
  const rChild = trialGroupCorrections(mNested, catalog, [{ groupId: 'module:barrel', memberIds: ['p1', 'p2'] }], { maxTrials: 6 });
  assert.equal(rChild.ok, true);
  assert.ok(rChild.trials.some((t) => t.status === 'feasible'));

  // 3) Forged partial parent module (omitting grandchild p2, or omitting child p1 & p2) MUST be rejected!
  const rPartialParent = trialGroupCorrections(mNested, catalog, [{ groupId: 'module:turret', memberIds: ['p0', 'p1'] }]);
  assert.equal(rPartialParent.ok, false);
  assert.equal(rPartialParent.trials.length, 0);
  assert.ok(rPartialParent.errors.some((e) => e.code === 'forged-group-membership'));

  // 4) Unknown or invalid member inside nested child m.parts MUST NOT be dropped -> fail closed!
  const mUnknownChild = mkModel([base, p0, p1, p2], [{ n: 1, title: 'b' }, { n: 2, title: 'm' }, { n: 3, title: 't' }], {
    modules: [
      { id: 'turret', parts: ['p0'] },
      { id: 'barrel', parent: 'turret', parts: ['p1', 'ghost_part'] },
      { id: 'tip', parent: 'barrel' },
    ],
  });
  assert.equal(validate(mUnknownChild, catalog, STRICT_OPTS).ok, true);
  const rUnknownChild = trialGroupCorrections(mUnknownChild, catalog, [{ groupId: 'module:turret', memberIds: ['p0', 'p1', 'p2'] }]);
  assert.equal(rUnknownChild.ok, false);
  assert.equal(rUnknownChild.trials.length, 0);
  assert.ok(rUnknownChild.errors.some((e) => e.code === 'forged-group-membership' && e.msg.includes('ghost_part')));

  const mMalformedEntry = mkModel([base, p0, p1, p2], [{ n: 1, title: 'b' }, { n: 2, title: 'm' }, { n: 3, title: 't' }], {
    modules: [
      { id: 'turret', parts: ['p0'] },
      { id: 'barrel', parent: 'turret', parts: ['p1', ''] },
      { id: 'tip', parent: 'barrel' },
    ],
  });
  assert.equal(validate(mMalformedEntry, catalog, STRICT_OPTS).ok, true);
  const rMalformedEntry = trialGroupCorrections(mMalformedEntry, catalog, [{ groupId: 'module:turret', memberIds: ['p0', 'p1', 'p2'] }]);
  assert.equal(rMalformedEntry.ok, false);
  assert.equal(rMalformedEntry.trials.length, 0);
  assert.ok(rMalformedEntry.errors.some((e) => e.code === 'forged-group-membership'));

  // 5) Cyclic modules[].parent (2-node cycle, self-cycle, 66-node cycle past core validate's 64-step loop) & over-deep chain rejected fail-closed!
  const mCycle2 = mkModel([base, p0, p1, p2], [{ n: 1, title: 'b' }, { n: 2, title: 'm' }, { n: 3, title: 't' }], {
    modules: [
      { id: 'turret', parent: 'barrel', parts: ['p0'] },
      { id: 'barrel', parent: 'turret', parts: ['p1'] },
      { id: 'tip', parent: 'barrel' },
    ],
  });
  const rCycle2 = trialGroupCorrections(mCycle2, catalog, [{ groupId: 'module:turret', memberIds: ['p0', 'p1', 'p2'] }]);
  assert.equal(rCycle2.ok, false);
  assert.equal(rCycle2.trials.length, 0);
  assert.ok(rCycle2.stats.baseline.errorCodes.includes('module-cycle'));

  const mSelfCycle = mkModel([base, p0, p1, p2], [{ n: 1, title: 'b' }, { n: 2, title: 'm' }, { n: 3, title: 't' }], {
    modules: [
      { id: 'turret', parent: 'turret', parts: ['p0', 'p1', 'p2'] },
    ],
  });
  const rSelfCycle = trialGroupCorrections(mSelfCycle, catalog, [{ groupId: 'module:turret', memberIds: ['p0', 'p1', 'p2'] }]);
  assert.equal(rSelfCycle.ok, false);
  assert.equal(rSelfCycle.trials.length, 0);
  assert.ok(rSelfCycle.stats.baseline.errorCodes.includes('module-cycle'));

  // 66-node cycle slips past core.js's 64-step loop (baseline validate ok === true), so A's bounded traversal catches it directly!
  const longCycleModules = [];
  for (let d = 0; d < 66; d += 1) {
    longCycleModules.push({
      id: `c${d}`,
      parent: `c${(d + 65) % 66}`,
      ...(d === 0 ? { parts: ['p0'] } : {}),
      ...(d === 33 ? { parts: ['p1', 'p2'] } : {}),
    });
  }
  const mLongCycle = mkModel(
    [base, { ...p0, module: undefined }, { ...p1, module: undefined }, { ...p2, group: undefined }],
    [{ n: 1, title: 'b' }, { n: 2, title: 'm' }, { n: 3, title: 't' }],
    { modules: longCycleModules }
  );
  assert.equal(validate(mLongCycle, catalog, STRICT_OPTS).ok, true);
  const rLongCycle = trialGroupCorrections(mLongCycle, catalog, [{ groupId: 'module:c0', memberIds: ['p0', 'p1', 'p2'] }]);
  assert.equal(rLongCycle.ok, false);
  assert.equal(rLongCycle.trials.length, 0);
  assert.ok(rLongCycle.errors.some((e) => e.code === 'invalid-group-membership'));

  const deepModules = [{ id: 'm0', parts: ['p0'] }];
  for (let d = 1; d <= 70; d += 1) {
    deepModules.push({ id: `m${d}`, parent: `m${d - 1}`, ...(d === 70 ? { parts: ['p1', 'p2'] } : {}) });
  }
  const mTooDeep = mkModel(
    [base, { ...p0, module: undefined }, { ...p1, module: undefined }, { ...p2, group: undefined }],
    [{ n: 1, title: 'b' }, { n: 2, title: 'm' }, { n: 3, title: 't' }],
    { modules: deepModules }
  );
  assert.equal(validate(mTooDeep, catalog, STRICT_OPTS).ok, true);
  const rTooDeep = trialGroupCorrections(mTooDeep, catalog, [{ groupId: 'module:m0', memberIds: ['p0', 'p1', 'p2'] }]);
  assert.equal(rTooDeep.ok, false);
  assert.equal(rTooDeep.trials.length, 0);
  assert.ok(rTooDeep.errors.some((e) => e.code === 'invalid-group-membership'));

  // 6) Field-only resolution (p.group / p.module) preserved when model.modules is absent
  const g0 = { ...p0, group: 'legacy_pod' };
  const g1 = { ...p1, module: undefined, group: 'legacy_pod' };
  const mFieldOnly = mkModel([base, g0, g1], [{ n: 1, title: 'b' }, { n: 2, title: 'm' }]);
  assert.equal(mFieldOnly.modules, undefined);
  assert.equal(validate(mFieldOnly, catalog, STRICT_OPTS).ok, true);
  const rFieldOnly = trialGroupCorrections(mFieldOnly, catalog, [{ groupId: 'module:legacy_pod', memberIds: ['p0', 'p1'] }], { maxTrials: 6 });
  assert.equal(rFieldOnly.ok, true);
  const fieldMove = rFieldOnly.trials.find((t) => t.kind === 'move' && t.status === 'feasible');
  assert.ok(fieldMove, 'field-only module via p.group must still work when model.modules is absent');
  replayGroupAndVerify(mFieldOnly, fieldMove);
});
