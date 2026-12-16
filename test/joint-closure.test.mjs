/**
 * Phase 38 Task B tests: resolveJointClosure (pure deterministic topology & blocker resolver).
 *
 * Self-contained synthetic fixtures only; zero imports of group-plan/group-trials/catalog/out/.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveJointClosure } from '../src/core/repair/joint-closure.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function deepFreeze(value) {
  if (value && typeof value === 'object' && !ArrayBuffer.isView(value) && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function assertJsonSafe(value, label = 'root') {
  assert.ok(!ArrayBuffer.isView(value), `${label} must not be a typed array`);
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertJsonSafe(item, `${label}[${idx}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) assertJsonSafe(v, `${label}.${k}`);
    return;
  }
  assert.ok(value === null || ['string', 'number', 'boolean'].includes(typeof value), `${label} must be JSON scalar`);
}

function blockerCodes(res) {
  return (res.blockers || []).map((b) => b.code);
}

function errorCodes(res) {
  return (res.errors || []).map((e) => e.code);
}

function p(id, extra = {}) {
  return { id, part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', ...extra };
}

function reversePartsAndDecls(model) {
  return {
    ...model,
    parts: [...(model.parts || [])].reverse(),
    ...(model.modules ? {
      modules: [...model.modules].reverse().map((m) => ({
        ...m,
        ...(Array.isArray(m.parts) ? { parts: [...m.parts].reverse() } : {}),
      })),
    } : {}),
    ...(model.subassemblies ? {
      subassemblies: [...model.subassemblies].reverse().map((s) => ({
        ...s,
        ...(Array.isArray(s.parts) ? { parts: [...s.parts].reverse() } : {}),
      })),
    } : {}),
    ...(model.mechanisms ? {
      mechanisms: [...model.mechanisms].reverse().map((m) => ({
        ...m,
        ...(Array.isArray(m.parts) ? { parts: [...m.parts].reverse() } : {}),
      })),
    } : {}),
  };
}

test('B01: module isolation (no imports of group-plan, group-trials, catalog, or out/) and read-only immutability', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/core/repair/joint-closure.js'), 'utf8');
  assert.doesNotMatch(src, /group-plan\.js|group-trials\.js|catalog\/|out\//);

  const model = deepFreeze({
    format: 'brickbuild',
    version: '0.2',
    parts: [
      p('base'),
      p('a1', { module: 'A', snap: { on: 'base' } }),
      p('a2', { module: 'A', snap: { on: 'a1' } }),
      p('b1', { module: 'B', snap: { on: 'a2' } }),
      p('b2', { module: 'B', snap: { on: 'b1' } }),
    ],
    modules: [{ id: 'A' }, { id: 'B' }],
  });

  const res = resolveJointClosure(model, 'module:A');
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assertJsonSafe(res);
  assert.deepEqual(res.seedMemberIds, ['a1', 'a2']);
  assert.deepEqual(res.memberIds, ['a1', 'a2', 'b1', 'b2']);
  assert.deepEqual(res.addedMemberIds, ['b1', 'b2']);
  assert.equal(res.expanded, true);
});

test('B02: invalid model, malformed groupId, unknown seed, and <2-member seed fail closed (ok:false)', () => {
  const badModel = resolveJointClosure(null, 'module:A');
  assert.equal(badModel.ok, false);
  assert.ok(errorCodes(badModel).includes('model-invalid'));

  const dupModel = resolveJointClosure({ parts: [p('x'), p('x')] }, 'module:A');
  assert.equal(dupModel.ok, false);
  assert.ok(errorCodes(dupModel).includes('model-part-duplicate'));

  const model = {
    parts: [
      p('base'),
      p('solo_p', { module: 'solo', snap: { on: 'base' } }),
      p('one_known', { snap: { on: 'base' } }),
      p('leaf', { snap: { on: 'base' } }),
    ],
    modules: [
      { id: 'solo', parts: ['solo_p'] },
      { id: 'partial_unknown', parts: ['one_known', 'missing_id'] },
      { id: 'empty', parts: [] },
    ],
    subassemblies: [{ id: 'sub_solo', parts: ['solo_p'] }],
  };

  for (const badId of ['', null, undefined, 'tower', 'unknown:A', 'module:', 'module:\nbad', 'branch:']) {
    const r = resolveJointClosure(model, badId);
    assert.equal(r.ok, false, `expected invalid groupId ${String(badId)}`);
    assert.ok(errorCodes(r).includes('group-id-invalid'));
  }

  for (const unknownId of ['module:nonexistent', 'module:solo', 'module:partial_unknown', 'module:empty', 'subassembly:sub_solo', 'branch:leaf', 'branch:ghost']) {
    const r = resolveJointClosure(model, unknownId);
    assert.equal(r.ok, false, `expected unknown/too-small seed ${unknownId}`);
    assert.ok(errorCodes(r).includes('group-id-unknown'));
  }
});

test('B03: two-root bridge module A + attached module B expands cleanly, keeps stationary base/landmark out, and B stays unexpanded', () => {
  // Mirrors Acceptance fixture topology: broad stationary base + landmark + two independent roots in A cross-coupled by bridge + B attached to A.
  const model = deepFreeze({
    parts: [
      p('base'),
      p('landmark', { snap: { on: 'base' } }),
      p('a_root1', { module: 'A', snap: { on: 'base' } }),
      p('a_root2', { module: 'A', snap: { on: 'base' } }),
      p('a_bridge', { module: 'A', snap: { on: 'a_root1' } }),
      p('b1', { module: 'B', snap: { on: 'a_root2' } }),
      p('b2', { module: 'B', snap: { on: 'b1' } }),
    ],
    modules: [
      { id: 'A', label: 'Bridge Module' },
      { id: 'B', label: 'Attached Module' },
    ],
  });

  const resA = resolveJointClosure(model, 'module:A');
  assert.equal(resA.ok, true);
  assert.equal(resA.source, 'module');
  assert.deepEqual(resA.seedMemberIds, ['a_bridge', 'a_root1', 'a_root2']);
  assert.deepEqual(resA.addedMemberIds, ['b1', 'b2']);
  assert.deepEqual(resA.memberIds, ['a_bridge', 'a_root1', 'a_root2', 'b1', 'b2']);
  assert.deepEqual(resA.componentIds, ['module:A', 'module:B']);
  assert.equal(resA.expanded, true);
  assert.deepEqual(resA.blockers, []);
  assert.equal(resA.steps.length, 2);
  assert.deepEqual(resA.steps, [
    { kind: 'snap-child', fromId: 'a_root2', partId: 'b1', componentId: 'module:B' },
    { kind: 'unit-member', fromId: 'b1', partId: 'b2', componentId: 'module:B' },
  ]);
  assert.ok(!resA.memberIds.includes('base'));
  assert.ok(!resA.memberIds.includes('landmark'));

  // Resolving module:B does NOT pull in stationary parent a_root2 or module:A
  const resB = resolveJointClosure(model, 'module:B');
  assert.equal(resB.ok, true);
  assert.deepEqual(resB.seedMemberIds, ['b1', 'b2']);
  assert.deepEqual(resB.memberIds, ['b1', 'b2']);
  assert.deepEqual(resB.addedMemberIds, []);
  assert.equal(resB.expanded, false);
  assert.deepEqual(resB.componentIds, ['module:B']);
  assert.deepEqual(resB.steps, []);
  assert.deepEqual(resB.blockers, []);
});

test('B04: nested child modules, sparse field-only declarations, singleton intersecting units, and no upward climb to ancestor snap branches', () => {
  const model = deepFreeze({
    parts: [
      p('base'),
      p('parent_hub', { module: 'turret', snap: { on: 'base' } }),
      p('barrel_a', { module: 'barrel', snap: { on: 'parent_hub' } }),
      p('barrel_b', { group: 'tip', snap: { on: 'barrel_a' } }),
      p('sensor_single', { subassembly: 'optic', snap: { on: 'barrel_b' } }),
      p('hood', { snap: { on: 'sensor_single' } }),
    ],
    modules: [
      { id: 'turret' },
      { id: 'barrel', parent: 'turret' },
      { id: 'tip', parent: 'barrel' },
    ],
    // subassembly:optic is declared only via p.subassembly (sparse singleton!)
  });

  // Child module 'barrel' expands downward to 'tip' (already in seed) + outgoing snap child 'sensor_single' (singleton subassembly:optic) + 'hood',
  // without climbing up to stationary snap parent 'parent_hub' or ancestor 'module:turret' / 'branch:base'.
  const resBarrel = resolveJointClosure(model, 'module:barrel');
  assert.equal(resBarrel.ok, true);
  assert.deepEqual(resBarrel.seedMemberIds, ['barrel_a', 'barrel_b']);
  assert.deepEqual(resBarrel.memberIds, ['barrel_a', 'barrel_b', 'hood', 'sensor_single']);
  assert.deepEqual(resBarrel.addedMemberIds, ['hood', 'sensor_single']);
  assert.deepEqual(resBarrel.componentIds, ['module:barrel', 'module:tip', 'subassembly:optic']);
  assert.ok(!resBarrel.memberIds.includes('parent_hub'));
  assert.ok(!resBarrel.memberIds.includes('base'));

  // Parent module 'turret' includes complete transitive child closure ['barrel_a', 'barrel_b', 'parent_hub'] in its seed.
  const resTurret = resolveJointClosure(model, 'module:turret');
  assert.equal(resTurret.ok, true);
  assert.deepEqual(resTurret.seedMemberIds, ['barrel_a', 'barrel_b', 'parent_hub']);
  assert.deepEqual(resTurret.memberIds, ['barrel_a', 'barrel_b', 'hood', 'parent_hub', 'sensor_single']);
  assert.deepEqual(resTurret.componentIds, ['module:barrel', 'module:tip', 'module:turret', 'subassembly:optic']);

  // Sparse field-only module (no model.modules at all)
  const sparseOnly = deepFreeze({
    parts: [
      p('base'),
      p('x1', { group: 'legacy_g', snap: { on: 'base' } }),
      p('x2', { module: 'legacy_g', snap: { on: 'x1' } }),
      p('y1', { subassembly: 'tail', snap: { on: 'x2' } }),
    ],
  });
  const resSparse = resolveJointClosure(sparseOnly, 'module:legacy_g');
  assert.equal(resSparse.ok, true);
  assert.deepEqual(resSparse.seedMemberIds, ['x1', 'x2']);
  assert.deepEqual(resSparse.memberIds, ['x1', 'x2', 'y1']);
  assert.deepEqual(resSparse.componentIds, ['module:legacy_g', 'subassembly:tail']);
});

test('B05: genuine aliases preserve caller groupId & source while converging to identical memberIds/componentIds', () => {
  const model = deepFreeze({
    parts: [
      p('base'),
      p('s1', { module: 'pod', snap: { on: 'base' } }),
      p('s2', { module: 'pod', snap: { on: 's1' } }),
      p('c1', { module: 'cap', snap: { on: 's2' } }),
      p('c2', { module: 'cap', snap: { on: 'c1' } }),
    ],
    modules: [
      { id: 'pod', subassembly: true },
      { id: 'cap' },
    ],
  });

  const fromMod = resolveJointClosure(model, 'module:pod');
  const fromSub = resolveJointClosure(model, 'subassembly:pod');
  assert.equal(fromMod.ok, true);
  assert.equal(fromSub.ok, true);
  assert.equal(fromMod.groupId, 'module:pod');
  assert.equal(fromMod.source, 'module');
  assert.equal(fromSub.groupId, 'subassembly:pod');
  assert.equal(fromSub.source, 'subassembly');
  assert.deepEqual(fromSub.seedMemberIds, fromMod.seedMemberIds);
  assert.deepEqual(fromSub.memberIds, fromMod.memberIds);
  assert.deepEqual(fromSub.componentIds, ['module:cap', 'module:pod']);
  assert.deepEqual(fromSub.steps, fromMod.steps);

  // Branch alias on cap
  const capMod = resolveJointClosure(model, 'module:cap');
  const capBranch = resolveJointClosure(model, 'branch:c1');
  assert.equal(capBranch.groupId, 'branch:c1');
  assert.equal(capBranch.source, 'branch');
  assert.deepEqual(capBranch.memberIds, capMod.memberIds);
});

test('B06: symmetric component discovery and order-independent closure across permutations', () => {
  const canonical = {
    parts: [
      p('core'),
      p('l_r0', { module: 'left_root', snap: { on: 'core' } }),
      p('l_r1', { module: 'left_root', snap: { on: 'l_r0' } }),
      p('l_w0', { module: 'left_wing', snap: { on: 'l_r1' } }),
      p('l_w1', { module: 'left_wing' }),
      p('r_r0', { module: 'right_root', snap: { on: 'core' } }),
      p('r_r1', { module: 'right_root', snap: { on: 'r_r0' } }),
      p('r_w0', { module: 'right_wing', snap: { on: 'r_r1' } }),
      p('r_w1', { module: 'right_wing' }),
    ],
    modules: [
      { id: 'left_root', parts: ['l_r0', 'l_r1'] },
      { id: 'left_wing', parts: ['l_w0', 'l_w1'] },
      { id: 'right_root', parts: ['r_r0', 'r_r1'] },
      { id: 'right_wing', parts: ['r_w0', 'r_w1'] },
    ],
  };

  const leftRes = resolveJointClosure(canonical, 'module:left_root');
  const rightRes = resolveJointClosure(canonical, 'module:right_root');
  assert.equal(leftRes.ok, true);
  assert.equal(rightRes.ok, true);
  assert.equal(leftRes.seedMemberIds.length, rightRes.seedMemberIds.length);
  assert.equal(leftRes.memberIds.length, rightRes.memberIds.length);
  assert.equal(leftRes.addedMemberIds.length, rightRes.addedMemberIds.length);
  assert.deepEqual(
    leftRes.steps.map((s) => s.kind),
    rightRes.steps.map((s) => s.kind)
  );
  assert.deepEqual(leftRes.componentIds, ['module:left_root', 'module:left_wing']);
  assert.deepEqual(rightRes.componentIds, ['module:right_root', 'module:right_wing']);

  const shuffled = reversePartsAndDecls(canonical);
  for (const gid of ['module:left_root', 'module:right_root', 'branch:l_r0', 'branch:r_r0']) {
    assert.deepEqual(resolveJointClosure(shuffled, gid), resolveJointClosure(canonical, gid));
  }
});

test('B07: large closures exceeding 64 members are never silently truncated', () => {
  const parts = [p('base')];
  const modules = [];
  for (let i = 0; i < 80; i += 1) {
    const id = `n${String(i).padStart(2, '0')}`;
    const prev = i === 0 ? 'base' : `n${String(i - 1).padStart(2, '0')}`;
    const modId = `m${String(Math.floor(i / 2)).padStart(2, '0')}`;
    parts.push(p(id, { module: modId, snap: { on: prev } }));
    if (i % 2 === 0) modules.push({ id: modId });
  }
  const model = deepFreeze({ parts, modules });
  const res = resolveJointClosure(model, 'module:m00');
  assert.equal(res.ok, true);
  assert.equal(res.seedMemberIds.length, 2);
  assert.equal(res.memberIds.length, 80);
  assert.equal(res.addedMemberIds.length, 78);
  assert.equal(res.steps.length, 78);
  assert.equal(res.componentIds.length, 40);
  assert.deepEqual(res.blockers, []);
});

test('B08: fold-out mechanism intersection expands closure and records structured mechanism blockers (4->11 pattern)', () => {
  const model = deepFreeze({
    parts: [
      p('frame'),
      p('fr_i0', { module: 'front-root', snap: { on: 'frame' } }),
      p('fr_i1', { module: 'front-root', snap: { on: 'frame' } }),
      p('fr_u', { module: 'front-root', snap: { on: 'frame' } }),
      p('fr_p', { module: 'front-root', snap: { on: 'fr_i0' } }),
      p('arm0', { module: 'front-wing0', snap: { on: 'fr_i0' } }),
      p('wing0', { module: 'front-wing0', snap: { on: 'arm0' }, status: 'confirmed' }),
      p('arm1', { module: 'front-wing1', snap: { on: 'fr_i1' } }),
      p('wing1', { module: 'front-wing1', snap: { on: 'arm1' }, status: 'confirmed' }),
      p('ctr', { module: 'front-light', snap: { on: 'fr_p' } }),
      p('lamp', { module: 'front-light', snap: { on: 'ctr' } }),
      p('lens', { module: 'front-light', snap: { on: 'lamp' }, status: 'confirmed' }),
    ],
    modules: [
      { id: 'front-root', subassembly: true },
      { id: 'front-wing0', subassembly: true },
      { id: 'front-wing1', subassembly: true },
      { id: 'front-light', subassembly: true },
    ],
    mechanisms: [
      { id: 'wing-hinge-0', type: 'hinge', parts: ['arm0', 'wing0'], pivot: [0, 0, 0], axis: [0, 1, 0], range: [0, 20] },
      { id: 'wing-hinge-1', type: 'hinge', parts: ['arm1', 'wing1'], pivot: [2, 0, 0], axis: [0, -1, 0], range: [0, 20] },
    ],
  });

  const res = resolveJointClosure(model, 'module:front-root');
  assert.equal(res.ok, true);
  assert.equal(res.seedMemberIds.length, 4);
  assert.equal(res.memberIds.length, 11);
  assert.equal(res.addedMemberIds.length, 7);
  assert.equal(res.expanded, true);
  assert.deepEqual(res.componentIds, [
    'module:front-light',
    'module:front-root',
    'module:front-wing0',
    'module:front-wing1',
  ]);
  assert.deepEqual(blockerCodes(res), ['mechanism-intersection', 'mechanism-intersection']);
  assert.deepEqual(res.blockers.map((b) => b.mechanismId), ['wing-hinge-0', 'wing-hinge-1']);
  assert.deepEqual(res.blockers.map((b) => b.partId), ['arm0', 'arm1']);
});

test('B09: cycles, unknown refs, angled/motion subassemblies, mounts, and mount boundaries produce precise blockers; manual locks ignored by B', () => {
  // 1) Module parent 66-node cycle + unknown member reference
  const cycMods = [];
  for (let i = 0; i < 66; i += 1) {
    cycMods.push({
      id: `c${i}`,
      parent: `c${(i + 65) % 66}`,
      ...(i === 0 ? { parts: ['p0', 'ghost'] } : {}),
      ...(i === 33 ? { parts: ['p1'] } : {}),
    });
  }
  const resModCyc = resolveJointClosure({ parts: [p('p0'), p('p1')], modules: cycMods }, 'module:c0');
  assert.equal(resModCyc.ok, true);
  assert.deepEqual(resModCyc.seedMemberIds, ['p0', 'p1']);
  assert.ok(blockerCodes(resModCyc).includes('module-cycle'));
  assert.ok(blockerCodes(resModCyc).includes('unknown-member-reference'));

  // 2) Over-deep (>64) module hierarchy + dangling parent
  const deepModsTooFew = [{ id: 'd0', parent: 'missing_parent', parts: ['p0'] }];
  for (let i = 1; i <= 66; i += 1) {
    deepModsTooFew.push({ id: `d${i}`, parent: `d${i - 1}`, ...(i === 66 ? { parts: ['p1'] } : {}) });
  }
  assert.equal(resolveJointClosure({ parts: [p('p0'), p('p1')], modules: deepModsTooFew }, 'module:d0').ok, false);

  const deepMods = [{ id: 'd0', parent: 'missing_parent', parts: ['p0', 'p0b'] }];
  for (let i = 1; i <= 66; i += 1) {
    deepMods.push({ id: `d${i}`, parent: `d${i - 1}`, ...(i === 66 ? { parts: ['p1'] } : {}) });
  }
  const resDeep = resolveJointClosure({ parts: [p('p0'), p('p0b'), p('p1')], modules: deepMods }, 'module:d0');
  assert.equal(resDeep.ok, true);
  assert.ok(blockerCodes(resDeep).includes('module-depth-exceeded'));
  assert.ok(blockerCodes(resDeep).includes('unknown-module-parent'));

  // 3) Snap cycle & broken snap reference
  const resSnap = resolveJointClosure({
    parts: [
      p('a', { module: 'g', snap: { on: 'b' } }),
      p('b', { module: 'g', snap: { on: 'a' } }),
      p('c', { snap: { on: 'a' } }),
      p('d', { module: 'g2', snap: { on: 'c' } }),
      p('e', { module: 'g2', snap: { on: 'missing_part' } }),
    ],
  }, 'module:g');
  assert.equal(resSnap.ok, true);
  assert.ok(blockerCodes(resSnap).includes('snap-cycle'));
  assert.ok(blockerCodes(resSnap).includes('broken-snap-reference'));

  // 4) Angled & motion subassembly + motion anchor
  const resMotion = resolveJointClosure({
    parts: [
      p('base'),
      p('m1', { module: 'M', snap: { on: 'base' } }),
      p('m2', { module: 'M', snap: { on: 'm1' } }),
      p('ang1', { snap: { on: 'm2' } }),
      p('door', { snap: { on: 'base' } }),
    ],
    subassemblies: [
      { id: 'ang', parts: ['ang1'], pivot: [0, 0, 0], axis: [0, 1, 0], restAngle: 45 },
      { id: 'hinged', type: 'hinge', parts: ['door'], anchor: 'm1', pivot: [0, 0, 0], axis: [0, 1, 0], range: [0, 90] },
    ],
  }, 'module:M');
  assert.equal(resMotion.ok, true);
  assert.ok(blockerCodes(resMotion).includes('angled-subassembly'));
  assert.ok(blockerCodes(resMotion).includes('motion-subassembly'));
  assert.ok(blockerCodes(resMotion).includes('motion-subassembly-anchor'));

  // 5) mount !== snap.on (internal & external), p.mount === p.snap.on (safe), model.mounts, subassemblyAnchor
  const resMounts = resolveJointClosure({
    parts: [
      p('base'),
      p('a1', { module: 'A', mount: 'base', snap: { on: 'base' } }), // mount === snap.on -> safe!
      p('a2', { module: 'A', snap: { on: 'a1' } }),
      p('ext_mount', { mount: 'a2' }), // external non-snap mount onto a2 -> blocker
      p('ext_anchor', { subassemblyAnchor: 'a1' }), // external subassemblyAnchor onto a1 -> blocker
    ],
    mounts: [{ id: 'subM', on: 'a1' }],
  }, 'module:A');
  assert.equal(resMounts.ok, true);
  assert.deepEqual(blockerCodes(resMounts), [
    'explicit-assembly-mount',
    'external-mount-dependent',
    'external-subassembly-anchor-dependent',
  ]);

  // 6) Topology-only boundary: manual/confirmed locks do NOT trigger blockers in B (enforced by A/C)
  const resManualLocked = resolveJointClosure({
    parts: [
      p('base'),
      p('u1', { module: 'U', locked: true, status: 'confirmed', snap: { on: 'base' } }),
      p('u2', { module: 'U', protected: true, rootAt: [9, 9, 9], snap: { on: 'u1' } }),
    ],
  }, 'module:U');
  assert.equal(resManualLocked.ok, true);
  assert.deepEqual(resManualLocked.blockers, []);
});
