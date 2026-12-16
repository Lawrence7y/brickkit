// Phase 36 (A): 单实例零件替换、旋转与位置修正试算及物理门禁测试。
// 自包含夹具 + 真实合并目录；不读写 out/、不修改输入、串行执行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { mergeCatalogParts, partBoxes, partConnectors, snapPart, validate } from '../src/core/core.js';
import { recompute } from '../src/core/assembly/mounts.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { trialCorrections } from '../src/core/repair/correction-trials.js';

const read = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(read('../catalog/parts-ldraw.json').parts, read('../catalog/parts.json').parts),
  colors: read('../catalog/colors.json').colors,
};

const model = (parts, steps = [{ n: 1, title: 'base' }, { n: 2, title: 'upper' }], extra = {}) => ({
  format: 'brickbuild',
  version: '0.2',
  meta: { name: 'phase36-a-fixture', ...(extra.meta || {}) },
  parts,
  steps,
  ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'meta')),
});

const boxSig = (p, def) => JSON.stringify(
  partBoxes(p, def)
    .map((b) => [Math.round(b.x0 * 1e4), Math.round(b.x1 * 1e4), Math.round(b.y0 * 1e4), Math.round(b.y1 * 1e4), Math.round(b.z0 * 1e4), Math.round(b.z1 * 1e4)])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4] || a[5] - b[5])
);

const replayAndValidate = (baseModel, trial) => {
  const original = baseModel.parts.find((p) => p.id === trial.partId);
  assert.ok(original, `original part ${trial.partId} must exist`);
  const patchedPart = { ...original, ...trial.after };
  const patchedModel = {
    ...JSON.parse(JSON.stringify(baseModel)),
    parts: baseModel.parts.map((p) => (p.id === trial.partId ? JSON.parse(JSON.stringify(patchedPart)) : JSON.parse(JSON.stringify(p)))),
  };
  const report = validate(patchedModel, catalog, STRICT_OPTS);
  const recompModel = JSON.parse(JSON.stringify(patchedModel));
  recompute(recompModel, catalog);
  const recompPart = recompModel.parts.find((p) => p.id === trial.partId);
  const def = catalog.parts[patchedPart.part];
  assert.equal(boxSig(recompPart, def), boxSig(patchedPart, def), 'recompute must preserve exact target 3D boxes');
  assert.equal(recompPart.rot ?? 0, patchedPart.rot ?? 0, 'recompute must preserve resolved rot');
  assert.equal(recompPart.up || '+y', patchedPart.up || '+y', 'recompute must preserve resolved up');
  return { patchedPart, recompPart, recompModel, report };
};

test('A01. planted single-stud offset: recovers exact 1-stud move via snapPart & replays cleanly via spread overlay', () => {
  // 2x4 base at [0,0,0]; 1x2 upper brick (inferred, snapped) planted 1 stud left at [0,3,0] instead of [1,3,0]
  const m = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    {
      id: 'top', part: '3004', color: 4, at: [0, 3, 0], rot: 0, up: '+y', snot: 0,
      rootAt: [0, 3, 0], status: 'inferred', step: 2,
      snap: { on: 'base', stud: 0, receptor: 0 },
    },
  ]);

  const r = trialCorrections(m, catalog, [{ partId: 'top', candidates: [] }]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
  const moveRight = r.trials.find((t) =>
    t.partId === 'top'
    && t.kind === 'move'
    && t.status === 'feasible'
    && t.after.at[0] === 1 && t.after.at[1] === 3 && t.after.at[2] === 0
  );
  assert.ok(moveRight, 'should find 1-stud +x move via snapPart');
  assert.equal(moveRight.identityAccepted, false);
  assert.equal(moveRight.anchorChanged, true);
  assert.equal(moveRight.after.snap?.on, 'base');
  assert.equal(typeof moveRight.after.snap?.stud, 'number');
  assert.equal(typeof moveRight.after.snap?.receptor, 'number');
  assert.deepEqual(moveRight.after.rootAt, [1, 3, 0], 'rootAt must track new after.at without becoming stale');
  assert.equal(Object.values(moveRight.after).includes(undefined), false);

  const { patchedPart, report } = replayAndValidate(m, moveRight);
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(patchedPart.at, [1, 3, 0]);
  assert.deepEqual(patchedPart.rootAt, [1, 3, 0]);
});

test('A02. rotation: meaningful 90° rotations succeed without replacements; symmetric cube/180° no-ops do not waste budget', () => {
  // Asymmetric 2x2 slope (3039) on a 2x4 base: 90/180/270 are all distinct rotations
  const mSlope = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'slp', part: '3039', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2, status: 'inferred', snap: { on: 'base', stud: 0, receptor: 0 } },
  ]);
  const rSlope = trialCorrections(mSlope, catalog, [{ partId: 'slp', candidates: [] }]);
  assert.equal(rSlope.ok, true);
  const rot90 = rSlope.trials.find((t) => t.kind === 'rotate' && t.after.rot === 90 && t.status === 'feasible');
  const rot180 = rSlope.trials.find((t) => t.kind === 'rotate' && t.after.rot === 180 && t.status === 'feasible');
  assert.ok(rot90, '90 deg slope rotation should be found');
  assert.ok(rot180, '180 deg slope rotation should be found');
  assert.equal(replayAndValidate(mSlope, rot90).report.ok, true);

  // 1x1 symmetric cube (3005) on a 1x1 base (3005): 90/180/270 rotations are geometric no-ops!
  const mCube = model([
    { id: 'base', part: '3005', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'cube', part: '3005', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2, snap: { on: 'base', stud: 0, receptor: 0 } },
  ]);
  const rCube = trialCorrections(mCube, catalog, [{ partId: 'cube', candidates: [] }]);
  assert.equal(rCube.ok, true);
  assert.equal(rCube.stats.evaluated, 0, 'symmetric cube same-anchor rotations must not waste evaluation budget');
  assert.ok(rCube.stats.noOps >= 3, '90/180/270 cube rotations filtered as geometric no-ops');
  assert.equal(rCube.trials.length, 0);

  // 2x4 symmetric brick (3001) on 2x4 base (3001) snapped on stud 0: 180 deg centered is a no-op,
  // while 90 vs 270 centered are deduplicated.
  const m2x4 = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'bar', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2, status: 'inferred' },
  ]);
  const r2x4 = trialCorrections(m2x4, catalog, [{ partId: 'bar', candidates: [] }]);
  assert.ok(r2x4.stats.noOps >= 1, '180 deg identical-box rotation filtered as no-op');
  assert.ok(r2x4.stats.duplicates >= 1, 'equivalent rotated placements deduplicated');

  // 1x2 brick (3004) snapped at stud 0 on 2x4 base with explicit lock on anchor (status omitted):
  // rot 90 around stud 0 is feasible, rot 180 around stud 0 changes footprint -> feasible,
  // while rotating around center onto exact same box/connectors is filtered as no-op!
  const mRect = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'top', part: '3004', color: 4, at: [1, 3, 0], rot: 0, up: '+y', step: 2 },
  ]);
  const rRect = trialCorrections(mRect, catalog, [{ partId: 'top', candidates: [] }]);
  const feasibleRots = rRect.trials.filter((t) => t.kind === 'rotate' && t.status === 'feasible');
  assert.ok(feasibleRots.some((t) => t.after.rot === 90 || t.after.rot === 270), 'meaningful 90/270 rotation found');
  // No trial should ever emit identical geometry to baseline for same design
  for (const t of rRect.trials) {
    if (t.after.part === t.before.part) {
      const samePos = JSON.stringify(t.after.at) === JSON.stringify(t.before.at);
      const sameRot = (t.after.rot ?? 0) === (t.before.rot ?? 0) && t.after.up === t.before.up;
      assert.equal(samePos && sameRot, false);
    }
  }
});

test('A03. alternate design: supports same-geometry replacement (for B inconclusive) and changed footprint/height', () => {
  // Base 2x4, upper 1x2 plate (3023) at [0, 3, 0] (inferred):
  // - 3004 (1x2 brick, height 3 -> changed height)
  // - 3022 (2x2 plate, changed footprint)
  // - 3020 (2x4 plate, changed footprint)
  // Plus a 2x4 brick replaced by same-geometry 5174 (must NOT be filtered as no-op)
  const m = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'plate', part: '3023', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2, status: 'inferred' },
  ]);
  const r = trialCorrections(m, catalog, [{ partId: 'plate', candidates: ['3004', '3022', '3020'] }]);
  assert.equal(r.ok, true);
  for (const cand of ['3004', '3022', '3020']) {
    const t = r.trials.find((x) => x.after.part === cand && x.status === 'feasible');
    assert.ok(t, `changed footprint/height candidate ${cand} should be feasible`);
    const replayed = replayAndValidate(m, t);
    assert.equal(replayed.report.ok, true);
    assert.deepEqual(replayed.report.warnings, []);
  }

  // Same-geometry replacement: 3001 -> 5174 (must be evaluated, not skipped as no-op!)
  const mSame = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'upper', part: '3001', color: 4, at: [0, 3, 0], step: 2, status: 'inferred' },
  ]);
  const rSame = trialCorrections(mSame, catalog, [{ partId: 'upper', candidates: ['5174'] }]);
  const sameGeomTrial = rSame.trials.find((x) => x.after.part === '5174' && x.kind === 'replace');
  assert.ok(sameGeomTrial, 'same-geometry replacement must be evaluated so B can test projection');
  assert.equal(sameGeomTrial.status, 'feasible');
  assert.ok(sameGeomTrial.reasons.includes('same-geometry-replacement-needs-visual-check'));
});

test('A04. under-snapped & legitimate side attachment work safely; special geometry abstains', () => {
  // Under-snapped plate hanging underneath an upper overhang brick
  const mUnder = model([
    { id: 'pillar', part: '3003', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'beam', part: '3001', color: 1, at: [0, 3, 0], step: 2 },
    { id: 'hang', part: '3023', color: 4, at: [2, 2, 0], step: 3, status: 'inferred', snap: { on: 'beam', stud: 4, receptor: 0, under: true } },
  ], [{ n: 1, title: 'p' }, { n: 2, title: 'b' }, { n: 3, title: 'h' }]);
  const rUnder = trialCorrections(mUnder, catalog, [{ partId: 'hang', candidates: ['3024'] }]);
  assert.equal(rUnder.ok, true);
  const underReplace = rUnder.trials.find((t) => t.partId === 'hang' && t.after.part === '3024' && t.status === 'feasible');
  assert.ok(underReplace, 'under-snapped replacement should be feasible');
  assert.equal(underReplace.after.snap?.under, true);
  assert.equal(replayAndValidate(mUnder, underReplace).report.ok, true);

  // Legitimate side attachment: plain plate 3023 snapped to side stud of 87087 (up: '+z', snot: 0)
  const core = { id: 'core', part: '87087', color: 1, at: [0, 0, 0], step: 1 };
  const sideSnapped = snapPart(core, catalog.parts['87087'], 1, { id: 'side', part: '3023', color: 4, step: 2, status: 'inferred' }, catalog.parts['3023'], 0);
  const mSide = model([
    core,
    { ...sideSnapped, snap: { on: 'core', stud: 1, receptor: 0 } },
  ]);
  const rSide = trialCorrections(mSide, catalog, [{ partId: 'side', candidates: ['3024'] }]);
  assert.equal(rSide.ok, true);
  const sideReplace = rSide.trials.find((t) => t.partId === 'side' && t.after.part === '3024' && t.status === 'feasible');
  assert.ok(sideReplace, 'legitimate side-attached plain plate replacement should succeed');
  assert.equal(sideReplace.after.up, '+z');
  assert.equal(replayAndValidate(mSide, sideReplace).report.ok, true);

  const sideRotate = rSide.trials.find((t) => t.partId === 'side' && t.kind === 'rotate' && t.status === 'feasible');
  assert.ok(sideRotate, 'legitimate side-attached plain plate rotation should succeed');
  assert.equal(sideRotate.after.up, '+z');
  assert.equal(replayAndValidate(mSide, sideRotate).report.ok, true);

  // Special geometry target (87087 snot brick) and special candidate (4739a doorframe) abstain
  const rSpecialTarget = trialCorrections(mSide, catalog, [{ partId: 'core', candidates: ['4733'] }]);
  assert.equal(rSpecialTarget.trials.length, 0);
  assert.ok(rSpecialTarget.exclusions.some((e) => e.partId === 'core' && e.code === 'specialized-geometry-abstain'));

  const mStack = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'top', part: '3001', color: 4, at: [0, 3, 0], step: 2, status: 'inferred' },
  ]);
  const rSpecialCand = trialCorrections(mStack, catalog, [{ partId: 'top', candidates: ['4739a'] }]);
  const abstain = rSpecialCand.trials.find((t) => t.after.part === '4739a');
  assert.equal(abstain?.status, 'unverified');
  assert.match(abstain?.reasons.join(' '), /specialized-geometry-abstain/);
  assert.equal(rSpecialCand.stats.skippedUnsupported, 1);
});

test('A05. collision & unsafe allowCollision exclusion & lost connection are strictly rejected', () => {
  // Wall blocks +x move and 2x4 expansion of top
  const mCol = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'wall', part: '3003', color: 2, at: [2, 3, 0], step: 1 },
    { id: 'top', part: '3003', color: 4, at: [0, 3, 0], step: 2, status: 'inferred', snap: { on: 'base', stud: 0, receptor: 0 } },
  ]);
  const rCol = trialCorrections(mCol, catalog, [{ partId: 'top', candidates: ['3001'] }]);
  const expandCol = rCol.trials.find((t) => t.partId === 'top' && t.kind === 'replace' && t.after.part === '3001');
  assert.equal(expandCol?.status, 'rejected');
  assert.match(expandCol?.reasons.join(' '), /overlap/);

  // Unsafe allowCollision exception: even if meta.allowCollision declares ['top', 'wall'],
  // moving/resizing 'top' into 'wall' must still be rejected!
  const mAllowCol = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'wall', part: '3003', color: 2, at: [2, 3, 0], step: 1 },
    { id: 'top', part: '3003', color: 4, at: [0, 3, 0], step: 2, status: 'inferred', snap: { on: 'base', stud: 0, receptor: 0 } },
  ], undefined, { meta: { allowCollision: [['top', 'wall']] } });
  const rAllowCol = trialCorrections(mAllowCol, catalog, [{ partId: 'top', candidates: ['3001'] }]);
  const unsafeExpand = rAllowCol.trials.find((t) => t.partId === 'top' && t.kind === 'replace' && t.after.part === '3001');
  assert.equal(unsafeExpand?.status, 'rejected');
  assert.match(unsafeExpand?.reasons.join(' '), /unsafe-collision-exclusion|overlap/);

  // Lost connection: 'top' sits on 'base' (without explicit snap) AND supports 'cap' above it at [0,6,0] (1x1).
  // Replacing 'base' with 65551 (1 stud at [3,3,1]) loses direct connection with 'top' -> rejected!
  const mLost = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'top', part: '3003', color: 4, at: [0, 3, 0], step: 2, status: 'inferred' },
    { id: 'cap', part: '3005', color: 14, at: [0, 6, 0], step: 2 },
  ]);
  const rLost = trialCorrections(mLost, catalog, [{ partId: 'top', candidates: ['3004'] }]);
  const moveAway = rLost.trials.find((t) => t.partId === 'top' && t.kind === 'move' && t.after.at[0] === 1);
  if (moveAway) {
    assert.equal(moveAway.status, 'rejected');
    assert.match(moveAway.reasons.join(' '), /lost-direct-connection|new-structural-error/);
  }
  const replace2x4 = trialCorrections(mLost, catalog, [{ partId: 'base', candidates: ['65551'] }]);
  const badBase = replace2x4.trials.find((t) => t.kind === 'replace' && t.after.part === '65551');
  assert.equal(badBase?.status, 'rejected');
  assert.match(badBase?.reasons.join(' '), /lost-direct-connection/);
});

test('A06. protected / confirmed / manual / mechanism / subassembly / dangling / ground-only exclusions', () => {
  const baseParts = [
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'confirmed', part: '3004', color: 4, at: [0, 3, 0], step: 2, status: 'confirmed' },
    { id: 'manual', part: '3005', color: 4, at: [2, 3, 0], step: 2, manualLock: true, status: 'inferred' },
    { id: 'prot', part: '3005', color: 4, at: [3, 3, 0], step: 2, protected: true, status: 'inferred' },
    { id: 'mod_m', part: '3005', color: 4, at: [3, 3, 1], step: 2, status: 'inferred' },
  ];
  const m = model(baseParts, [{ n: 1, title: 'b' }, { n: 2, title: 'u' }], {
    modules: [{ id: 'wing', label: 'wing', parts: ['mod_m'] }],
  });
  const r = trialCorrections(m, catalog, [
    { partId: 'confirmed', candidates: [] },
    { partId: 'manual', candidates: [] },
    { partId: 'prot', candidates: [] },
    { partId: 'mod_m', candidates: [] },
  ]);
  assert.equal(r.ok, true);
  assert.equal(r.trials.length, 0);
  assert.equal(r.stats.protectedExcluded, 4);
  assert.equal(r.stats.evaluated, 0);
  for (const id of ['confirmed', 'manual', 'prot', 'mod_m']) {
    assert.ok(r.exclusions.some((e) => e.partId === id && e.code === 'protected-part'));
  }

  // Ground-only tile with 0 connector neighbors -> excluded without passing
  const mGroundOnly = model([{ id: 'tile', part: '3069b', color: 1, at: [0, 0, 0], step: 1 }], [{ n: 1, title: 't' }]);
  const rGround = trialCorrections(mGroundOnly, catalog, [{ partId: 'tile', candidates: ['3069a'] }]);
  assert.equal(rGround.ok, true);
  assert.equal(rGround.trials.length, 0);
  assert.ok(rGround.exclusions.some((e) => e.partId === 'tile' && e.code === 'ground-only-no-connector-evidence'));

  // Subassembly member -> excluded
  const mSub = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'sub', part: '3003', color: 4, at: [0, 3, 0], step: 1, subassembly: 'pod', subassemblyAnchor: 'sub' },
  ], [{ n: 1, title: 'all' }]);
  const rSub = trialCorrections(mSub, catalog, [{ partId: 'sub', candidates: [] }]);
  assert.equal(rSub.trials.length, 0);
  assert.ok(rSub.exclusions.some((e) => e.partId === 'sub' && e.code === 'mechanism-or-subassembly-excluded'));
});

test('A07. invalid baseline snap index & child dependencies & explicit index preservation', () => {
  // Broken baseline snap index (out-of-bounds stud 99) -> refused cleanly!
  const mBrokenSnap = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'top', part: '3004', color: 4, at: [0, 3, 0], step: 2, status: 'inferred', snap: { on: 'base', stud: 99, receptor: 0 } },
  ]);
  const rBroken = trialCorrections(mBrokenSnap, catalog, [{ partId: 'top', candidates: [] }]);
  assert.equal(rBroken.trials.length, 0);
  assert.equal(rBroken.stats.evaluated, 0);
  assert.ok(rBroken.exclusions.some((e) => e.partId === 'top' && e.code === 'baseline-snap-index-broken'));

  // Child dependency: 'mid' is parent of 'cap' (cap.snap.on === 'mid').
  // Moving/rotating 'mid' is prohibited; replacing 'mid' with incompatible stud layout (65551) is rejected;
  // replacing 'mid' with compatible stud layout (5174) succeeds only if child anchor stays identical.
  const mChild = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'mid', part: '3001', color: 4, at: [0, 3, 0], step: 2, status: 'inferred' },
    { id: 'cap', part: '3005', color: 14, at: [0, 6, 0], step: 2, snap: { on: 'mid', stud: 0, receptor: 0 } },
  ]);
  const rChildNoCand = trialCorrections(mChild, catalog, [{ partId: 'mid', candidates: [] }]);
  assert.equal(rChildNoCand.trials.length, 0);
  assert.ok(rChildNoCand.exclusions.some((e) => e.partId === 'mid' && e.code === 'child-dependency-no-move'));

  const rChildCand = trialCorrections(mChild, catalog, [{ partId: 'mid', candidates: ['65551', '5174'] }]);
  assert.equal(rChildCand.trials.some((t) => t.kind === 'move' || t.kind === 'rotate'), false);
  const badRep = rChildCand.trials.find((t) => t.after.part === '65551');
  const okRep = rChildCand.trials.find((t) => t.after.part === '5174');
  assert.equal(badRep?.status, 'rejected');
  assert.match(badRep?.reasons.join(' '), /snap-index-broken/);
  assert.equal(okRep?.status, 'feasible');
  assert.equal(replayAndValidate(mChild, okRep).report.ok, true);

  // Explicit snap index constraint on non-inferred/non-uncertain part:
  // never changes parent or stud/receptor index, only allows same-anchor rotation/replacement
  const mExplicit = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'top', part: '3004', color: 4, at: [0, 3, 0], rot: 0, step: 2, snap: { on: 'base', stud: 0, receptor: 0 } },
  ]);
  const rExplicit = trialCorrections(mExplicit, catalog, [{ partId: 'top', candidates: [] }]);
  assert.ok(rExplicit.trials.length > 0);
  for (const t of rExplicit.trials) {
    assert.equal(t.after.snap?.on, 'base');
    assert.equal(t.after.snap?.stud, 0);
    assert.equal(t.after.snap?.receptor, 0);
    assert.equal(Boolean(t.anchorChanged), false);
  }
});

test('A08. budget 0 / invalid / truncation / fairness across targets & trial types', () => {
  const m = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'p1', part: '3004', color: 4, at: [0, 3, 0], step: 2, status: 'inferred' },
    { id: 'p2', part: '3023', color: 14, at: [2, 3, 0], step: 2, status: 'inferred' },
  ]);
  const reqs = [
    { partId: 'p1', candidates: ['3023'] },
    { partId: 'p2', candidates: ['3004'] },
  ];

  // Budget 0: makes NO trials, baseline still checked, ok: true
  const r0 = trialCorrections(m, catalog, reqs, { maxTrials: 0 });
  assert.equal(r0.ok, true);
  assert.equal(r0.trials.length, 0);
  assert.equal(r0.stats.budget, 0);
  assert.equal(r0.stats.evaluated, 0);
  assert.ok(r0.stats.truncated > 0);
  assert.ok(r0.warnings.some((w) => w.code === 'trial-budget-zero'));
  assert.ok(r0.warnings.some((w) => w.code === 'trials-truncated'));

  // Invalid budgets: fail closed
  for (const bad of [-1, 101, 1.5, '4', null]) {
    const rBad = trialCorrections(m, catalog, reqs, { maxTrials: bad });
    assert.equal(rBad.ok, false);
    assert.ok(rBad.errors.some((e) => e.code === 'invalid-max-trials'));
    assert.equal(rBad.stats.evaluated, 0);
    assert.equal(rBad.trials.length, 0);
  }

  // Fairness across targets with tight budget=2: both p1 and p2 get 1 trial
  const rFair2 = trialCorrections(m, catalog, reqs, { maxTrials: 2 });
  assert.equal(rFair2.ok, true);
  assert.equal(rFair2.stats.evaluated, 2);
  assert.ok(rFair2.stats.truncated > 0);
  assert.deepEqual(rFair2.trials.map((t) => t.partId), ['p1', 'p2']);

  // Fairness across types for a single target with budget=3: cycles replace -> rotate -> move
  const rTypeFair = trialCorrections(m, catalog, [{ partId: 'p1', candidates: ['3023'] }], { maxTrials: 3 });
  assert.equal(rTypeFair.stats.evaluated, 3);
  const kinds = rTypeFair.trials.map((t) => t.kind);
  assert.ok(kinds.includes('replace') && kinds.includes('rotate') && kinds.includes('move'),
    `expected replace, rotate, move in tight budget, got ${JSON.stringify(kinds)}`);
});

test('A09. determinism, zero input mutation, invalid baseline, and prototype-safe IDs', () => {
  const m = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'toString', part: '3004', color: 4, at: [0, 3, 0], step: 2, status: 'inferred' },
    { id: 'constructor', part: '3023', color: 14, at: [2, 3, 0], step: 2, status: 'inferred' },
  ]);
  const reqs = [
    { partId: 'toString', candidates: ['3023'] },
    { partId: 'constructor', candidates: ['3004'] },
  ];
  const snapshot = JSON.stringify({ m, catalog, reqs });

  const a = trialCorrections(m, catalog, reqs, { maxTrials: 8 });
  const b = trialCorrections(m, catalog, reqs, { maxTrials: 8 });
  assert.equal(JSON.stringify({ m, catalog, reqs }), snapshot, 'inputs must never be mutated');
  assert.deepEqual(a, b, 'repeated calls must be byte-identical');
  assert.equal(a.ok, true);
  assert.equal(a.stats.changedModelParts, 0);
  assert.equal('model' in a || 'patched' in a, false);

  // Invalid baseline cannot be flipped to feasible
  const mBad = model([{ id: 'ghost', part: 'NO-SUCH-PART', color: 1, at: [0, 0, 0], step: 1 }], [{ n: 1, title: 'bad' }]);
  const rBad = trialCorrections(mBad, catalog, [{ partId: 'ghost', candidates: ['3001'] }]);
  assert.equal(rBad.ok, false);
  assert.ok(rBad.errors.some((e) => e.code === 'baseline-invalid'));
  assert.equal(rBad.trials.length, 0);
  assert.equal(rBad.stats.evaluated, 0);

  // Bad top-level arguments fail closed cleanly without throwing
  assert.equal(trialCorrections(null, catalog, []).ok, false);
  assert.equal(trialCorrections(m, null, []).ok, false);
  assert.equal(trialCorrections(m, catalog, 'bad').ok, false);
  assert.equal(trialCorrections(m, catalog, [], null).ok, false);
});

test('A10. SNOT depth preservation, cantilever warning rejection, and mechanism exclusion', () => {
  // SNOT depth snot=1 on a side plate: replacement preserves snot=1 & replays cleanly
  const core = { id: 'core', part: '87087', color: 1, at: [0, 0, 0], step: 1 };
  const layer0 = snapPart(core, catalog.parts['87087'], 1, { id: 's0', part: '3024', color: 4, step: 2 }, catalog.parts['3024'], 0);
  const layer1Raw = snapPart(layer0, catalog.parts['3024'], 0, { id: 's1', part: '3024', color: 14, step: 3, status: 'inferred' }, catalog.parts['3024'], 0);
  const layer1 = { ...layer1Raw, at: [layer1Raw.at[0], layer1Raw.at[1], Math.round((layer1Raw.at[2] - 0.4) * 1e6) / 1e6], snot: 1, snap: { on: 's0', stud: 0, receptor: 0 } };
  const mSnotDepth = model([core, { ...layer0, snap: { on: 'core', stud: 1, receptor: 0 } }, layer1], [{ n: 1, title: 'c' }, { n: 2, title: 's0' }, { n: 3, title: 's1' }]);
  const rSnotDepth = trialCorrections(mSnotDepth, catalog, [{ partId: 's1', candidates: ['3070b'] }]);
  assert.equal(rSnotDepth.ok, true);
  const tileRep = rSnotDepth.trials.find((t) => t.partId === 's1' && t.after.part === '3070b' && t.status === 'feasible');
  assert.ok(tileRep, 'snot=1 replacement should be feasible');
  assert.equal(tileRep.after.snot, 1, 'SNOT depth must be preserved');
  assert.equal(replayAndValidate(mSnotDepth, tileRep).report.ok, true);

  // Cantilever single-stud rejection on reachable geometry (tip physically connected, NO explicit snap.on lock):
  // arm (1x4 plate 3710) starts at [0,3,0] sharing 2 studs with 2x2 base [0,0,0];
  // moving arm +1x to [1,3,0] leaves only 1 stud connecting arm+tip (4-stud span) -> must be evaluated and rejected!
  const mCant = model([
    { id: 'base', part: '3003', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'arm', part: '3710', color: 4, at: [0, 3, 0], step: 2, status: 'inferred', snap: { on: 'base', stud: 0, receptor: 0 } },
    { id: 'tip', part: '3024', color: 14, at: [3, 4, 0], step: 2 },
  ]);
  const rCant = trialCorrections(mCant, catalog, [{ partId: 'arm', candidates: [] }]);
  assert.equal(rCant.ok, true);
  const overhangMove = rCant.trials.find((t) => t.partId === 'arm' && t.kind === 'move' && t.after.at[0] === 1 && t.after.at[2] === 0);
  assert.ok(overhangMove, 'reachable +1x cantilever move must actually be evaluated');
  assert.equal(overhangMove.status, 'rejected');
  assert.match(overhangMove.reasons.join(' '), /new-structural-warning:cantilever-single-stud/);

  // Child lock still blocks moving when tip explicitly declares snap.on === 'arm'
  const mCantLocked = model([
    { id: 'base', part: '3003', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'arm', part: '3710', color: 4, at: [0, 3, 0], step: 2, status: 'inferred', snap: { on: 'base', stud: 0, receptor: 0 } },
    { id: 'tip', part: '3024', color: 14, at: [3, 4, 0], step: 2, snap: { on: 'arm', stud: 3, receptor: 0 } },
  ]);
  const rCantLocked = trialCorrections(mCantLocked, catalog, [{ partId: 'arm', candidates: [] }]);
  assert.equal(rCantLocked.trials.length, 0);
  assert.ok(rCantLocked.exclusions.some((e) => e.partId === 'arm' && e.code === 'child-dependency-no-move'));

  // Mechanism target excluded even when geometry is a plain brick
  const mMech = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'lid', part: '3004', color: 4, at: [0, 3, 0], step: 2, status: 'inferred' },
  ], [{ n: 1, title: 'b' }, { n: 2, title: 'm' }], {
    mechanisms: [{ id: 'hatch', type: 'removable', parts: ['lid'], offset: [0, 2, 0] }],
  });
  const rMech = trialCorrections(mMech, catalog, [{ partId: 'lid', candidates: ['3023'] }]);
  assert.equal(rMech.ok, true);
  assert.equal(rMech.trials.length, 0);
  assert.ok(rMech.exclusions.some((e) => e.partId === 'lid' && e.code === 'mechanism-or-subassembly-excluded'));
});

test('A11. implicit snap nonzero-offset reproduction: derived indices prevent recompute drift across all feasible trials', () => {
  const m = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'top', part: '3004', color: 4, at: [1, 3, 0], step: 2, status: 'inferred', rot: 0, up: '+y', snap: { on: 'base' } },
  ]);

  const r = trialCorrections(m, catalog, [{ partId: 'top', candidates: ['3023'] }]);
  assert.equal(r.ok, true);
  const feasible = r.trials.filter((t) => t.status === 'feasible');
  assert.ok(feasible.length >= 2, 'must find feasible replacement plus valid move/rotate/combined placements');

  const replaceAtOffset = feasible.find((t) => t.kind === 'replace' && t.after.part === '3023');
  assert.ok(replaceAtOffset, 'in-place replacement 3004 -> 3023 at [1,3,0] must be feasible');
  assert.deepEqual(replaceAtOffset.after.at, [1, 3, 0]);
  assert.equal(replaceAtOffset.after.snap?.on, 'base');
  assert.equal(Number.isInteger(replaceAtOffset.after.snap?.stud), true, 'must resolve explicit stud index');
  assert.equal(Number.isInteger(replaceAtOffset.after.snap?.receptor), true, 'must resolve explicit receptor index');
  assert.notEqual(replaceAtOffset.after.snap?.stud, 0, 'must not silently fall back to stud 0 for [1,3,0] offset');
  assert.equal(replaceAtOffset.after.snap?.rot, 0);
  assert.equal(replaceAtOffset.after.snap?.up, '+y');

  // Every feasible trial must survive spread overlay + recompute without any geometry drift!
  for (const t of feasible) {
    assert.equal(Number.isInteger(t.after.snap?.stud), true);
    assert.equal(Number.isInteger(t.after.snap?.receptor), true);
    assert.equal(t.after.snap?.rot, t.after.rot);
    assert.equal(t.after.snap?.up, t.after.up);
    const { patchedPart, recompPart, report } = replayAndValidate(m, t);
    assert.equal(report.ok, true);
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.warnings, []);
    assert.deepEqual(recompPart.at, patchedPart.at, `trial ${t.trialId} (${t.kind}) drifted under recompute`);
  }

  // Unresolvable implicit snap (no matching connector pair at baseline pose) must safely abstain
  const mBrokenImplicit = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'top', part: '3004', color: 4, at: [10, 3, 0], step: 2, status: 'inferred', snap: { on: 'base' } },
  ]);
  const rBrokenImp = trialCorrections(mBrokenImplicit, catalog, [{ partId: 'top', candidates: ['3023'] }]);
  assert.equal(rBrokenImp.ok, false);
  assert.equal(rBrokenImp.trials.length, 0);
});

test('A12. snap rot/up/along preservation, no stale snap fields, and no snap cycle on chained neighbors', () => {
  // 1) Explicit snap.rot & snap.up preserved/updated cleanly without stale overrides under recompute
  const mRot = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    {
      id: 'top', part: '3004', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2, status: 'inferred',
      snap: { on: 'base', stud: 0, receptor: 0, rot: 0, up: '+y' },
    },
  ]);
  const rRot = trialCorrections(mRot, catalog, [{ partId: 'top', candidates: ['3023'] }]);
  const rot90 = rRot.trials.find((t) => t.kind === 'rotate' && t.after.rot === 90 && t.status === 'feasible');
  assert.ok(rot90, 'should rotate to rot=90');
  assert.equal(rot90.after.snap?.rot, 90, 'snap.rot must be updated to 90 so recompute does not revert');
  assert.equal(rot90.after.snap?.up, '+y');
  const replayedRot = replayAndValidate(mRot, rot90);
  assert.equal(replayedRot.recompPart.rot, 90);

  // 2) Bar-clip snap with explicit along offset preserved on same anchor and rejected if unsupported
  const bar = { id: 'bar', part: '48336', color: 72, at: [0, 0, 0], step: 1 };
  const clipRecs = partConnectors({ id: 'c', part: '63868', at: [0, 0, 0], up: '+y', rot: 0 }, catalog.parts['63868']).receptors;
  const clipIdx = clipRecs.findIndex((x) => x.kind === 'clip');
  const clipSnapped = snapPart(bar, catalog.parts['48336'], 2, { id: 'clip', part: '63868', color: 4, up: '+y', rot: 180, step: 2, status: 'inferred' }, catalog.parts['63868'], clipIdx, { along: 0.5 });
  // Ensure integer grid validity check isn't violated (use snot:0 and check bar-clip or valid along; 48336 bar is at x=1, 63868 rec is at x=0.5 -> along 0.5 puts clip at at[0]=0!)
  const mAlong = model([
    bar,
    { ...clipSnapped, snap: { on: 'bar', stud: 2, receptor: clipIdx, rot: 180, up: '+y', along: 0.5 } },
  ]);
  const rAlong = trialCorrections(mAlong, catalog, [{ partId: 'clip', candidates: [] }]);
  assert.equal(rAlong.ok, true);
  for (const t of rAlong.trials.filter((x) => x.status === 'feasible')) {
    assert.equal(replayAndValidate(mAlong, t).report.ok, true);
  }

  // Unsupported along in baseline -> safely excluded without crash or silent corruption
  const mBadAlong = model([
    bar,
    { ...clipSnapped, snap: { on: 'bar', stud: 2, receptor: clipIdx, rot: 180, up: '+y', along: 99 } },
  ]);
  const rBadAlong = trialCorrections(mBadAlong, catalog, [{ partId: 'clip', candidates: [] }]);
  assert.equal(rBadAlong.trials.length, 0);
  assert.ok(rBadAlong.exclusions.some((e) => e.partId === 'clip' && e.code === 'baseline-snap-index-broken'));

  // 3) Unsnapped target with a direct neighbor whose snap chain depends on target must never create a snap cycle
  const mChain = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'mid', part: '3003', color: 4, at: [0, 3, 0], step: 2, status: 'inferred' },
    { id: 'bridge', part: '3001', color: 2, at: [0, 6, 0], step: 2, snap: { on: 'mid', stud: 0, receptor: 0 } },
  ]);
  const rChain = trialCorrections(mChain, catalog, [{ partId: 'mid', candidates: ['3022'] }]);
  for (const t of rChain.trials) {
    assert.notEqual(t.after.snap?.on, 'bridge', 'must never snap onto a descendant in snap chain');
  }
});

test('A13. preexisting non-target recompute failure fails closed (never feasible) while preserving explicit target exclusions', () => {
  const m = model([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'target', part: '3005', color: 4, at: [0, 3, 0], step: 2, status: 'inferred', snap: { on: 'base', stud: 0, receptor: 0 } },
    { id: 'other', part: '3005', color: 1, at: [3, 3, 0], step: 2, snap: { on: 'base', stud: 999, receptor: 0 } },
  ]);

  // Baseline passes strict validate, yet recompute throws missing stud #999 on unrelated part 'other'
  assert.equal(validate(m, catalog, STRICT_OPTS).ok, true);
  assert.throws(() => recompute(JSON.parse(JSON.stringify(m)), catalog), /#999/);

  const r = trialCorrections(m, catalog, [{ partId: 'target', candidates: ['3024'] }]);
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((w) => w.code === 'baseline-recompute-failed'));
  assert.ok(r.trials.length > 0, 'candidates should still be evaluated and fail closed');
  assert.equal(r.stats.byStatus.feasible, 0, 'no candidate may be feasible when full assembly replay throws');
  for (const t of r.trials) {
    assert.notEqual(t.status, 'feasible');
    assert.equal(t.status, 'unverified');
    assert.match(t.reasons.join(' '), /baseline-recompute-failed/);
  }

  // Explicit broken snap index on target itself still excludes via baseline-snap-index-broken
  const rBrokenTarget = trialCorrections(m, catalog, [{ partId: 'other', candidates: ['3024'] }]);
  assert.equal(rBrokenTarget.trials.length, 0);
  assert.ok(rBrokenTarget.exclusions.some((e) => e.partId === 'other' && e.code === 'baseline-snap-index-broken'));
});
