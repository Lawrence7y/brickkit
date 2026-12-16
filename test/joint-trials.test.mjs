// Phase 38 (A): 跨组件联合刚体纠错物理试算与严格边界重配对测试。
// 自包含真实合并目录 + 合成整机；无 out/ 依赖、无绝对私有路径、无网络、不修改输入。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  mergeCatalogParts,
  partBoxes,
  partConnectors,
  snapPart,
  validate,
} from '../src/core/core.js';
import { recompute } from '../src/core/assembly/mounts.js';
import { partsCollide } from '../src/core/collision/sweep.js';
import { ROTS, UPS } from '../src/core/geom/transforms.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { resolveJointClosure } from '../src/core/repair/joint-closure.js';
import {
  trialJointCorrections,
  JOINT_TRIALS_FORMAT,
} from '../src/core/repair/joint-trials.js';
import {
  trialGroupCorrections,
  GROUP_TRIALS_FORMAT,
} from '../src/core/repair/group-trials.js';

const read = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(read('../catalog/parts-ldraw.json').parts, read('../catalog/parts.json').parts),
  colors: read('../catalog/colors.json').colors,
};

const POSE_KEYS = new Set(['part', 'at', 'rot', 'up', 'snot', 'rootAt', 'snap']);
const SNAP_KEYS = new Set(['on', 'stud', 'receptor', 'under', 'rot', 'up', 'along']);

const clone = (v) => JSON.parse(JSON.stringify(v));
const mkSteps = (n) => Array.from({ length: n }, (_, i) => ({ n: i + 1, title: `s${i + 1}` }));

const boxSig = (p, def) => JSON.stringify(
  partBoxes(p, def)
    .map((b) => [
      Math.round(b.x0 * 1e4), Math.round(b.x1 * 1e4),
      Math.round(b.y0 * 1e4), Math.round(b.y1 * 1e4),
      Math.round(b.z0 * 1e4), Math.round(b.z1 * 1e4),
    ])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4] || a[5] - b[5])
);

const strictBaseline = (model, label = 'model') => {
  const report = validate(model, catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `${label} strict baseline errors: ${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, [], `${label} strict baseline errors`);
  assert.deepEqual(report.warnings, [], `${label} strict baseline warnings`);
  const recomp = clone(model);
  recompute(recomp, catalog);
  for (let i = 0; i < model.parts.length; i += 1) {
    const def = catalog.parts[model.parts[i].part];
    assert.equal(boxSig(recomp.parts[i], def), boxSig(model.parts[i], def), `${label} baseline recompute drift ${model.parts[i].id}`);
  }
  return report;
};

function assertPoseShape(pose, orig, field, { after = false } = {}) {
  assert.ok(pose && typeof pose === 'object', `${field} pose missing`);
  for (const key of Object.keys(pose)) assert.ok(POSE_KEYS.has(key), `${field} non-pose key ${key}`);
  assert.equal(pose.part, orig.part, `${field} part changed`);
  assert.ok(Array.isArray(pose.at) && pose.at.length === 3 && pose.at.every((n) => typeof n === 'number' && Number.isFinite(n)), `${field} at invalid`);
  assert.ok(ROTS.includes(pose.rot), `${field} rot invalid ${JSON.stringify(pose.rot)}`);
  assert.ok(UPS.includes(pose.up), `${field} up invalid ${JSON.stringify(pose.up)}`);
  if (pose.snot !== undefined) assert.ok(Number.isFinite(pose.snot), `${field} snot invalid`);
  if (pose.rootAt !== undefined) {
    assert.ok(Array.isArray(pose.rootAt) && pose.rootAt.length === 3 && pose.rootAt.every(Number.isFinite), `${field} rootAt invalid`);
  }
  if (pose.snap !== undefined) {
    const snap = pose.snap;
    assert.ok(snap && typeof snap === 'object' && typeof snap.on === 'string' && snap.on.length > 0, `${field} snap.on missing`);
    for (const key of Object.keys(snap)) assert.ok(SNAP_KEYS.has(key), `${field} snap extra key ${key}`);
    const hasStud = Object.hasOwn(snap, 'stud');
    const hasReceptor = Object.hasOwn(snap, 'receptor');
    assert.equal(hasStud, hasReceptor, `${field} partial snap indices`);
    if (hasStud) {
      assert.ok(Number.isInteger(snap.stud) && snap.stud >= 0, `${field} snap.stud invalid`);
      assert.ok(Number.isInteger(snap.receptor) && snap.receptor >= 0, `${field} snap.receptor invalid`);
    } else if (after) {
      assert.fail(`${field} after snap must carry solved stud/receptor indices`);
    }
    if (snap.under !== undefined) assert.equal(typeof snap.under, 'boolean', `${field} snap.under invalid`);
    if (snap.rot !== undefined) assert.ok(ROTS.includes(snap.rot), `${field} snap.rot invalid`);
    if (snap.up !== undefined) assert.ok(UPS.includes(snap.up), `${field} snap.up invalid`);
    if (snap.along !== undefined) assert.ok(Number.isInteger(snap.along) && snap.along >= 0, `${field} snap.along invalid`);
  }
}

/** 对单个可行试算做严格回放：成员位姿覆写、非目标件与元数据不变、STRICT validate + recompute 零漂移。 */
function replayJointAndVerify(baseModel, trial, expectedClosureIds = null) {
  assert.equal(trial.identityAccepted, false);
  assert.deepEqual(trial.memberIds, [...trial.memberIds].sort(), 'trial.memberIds must be sorted');
  assert.equal(new Set(trial.memberIds).size, trial.memberIds.length, 'trial.memberIds must be unique');
  if (expectedClosureIds) assert.deepEqual(trial.memberIds, expectedClosureIds);
  assert.equal(trial.changes.length, trial.memberIds.length, 'changes must cover complete union');
  assert.deepEqual(trial.changes.map((c) => c.partId), trial.memberIds, 'changes must align with sorted memberIds');

  const memberSet = new Set(trial.memberIds);
  const originalById = new Map(baseModel.parts.map((p) => [p.id, p]));
  const changeById = new Map(trial.changes.map((c) => [c.partId, c]));

  const replayed = clone(baseModel);
  for (let i = 0; i < replayed.parts.length; i += 1) {
    const part = replayed.parts[i];
    const change = changeById.get(part.id);
    if (!memberSet.has(part.id)) {
      assert.equal(change, undefined, `non-member ${part.id} must not have a change`);
      continue;
    }
    assert.ok(change, `missing change for member ${part.id}`);
    assertPoseShape(change.before, part, `${part.id}.before`);
    assertPoseShape(change.after, part, `${part.id}.after`, { after: true });
    assert.equal(change.after.part, part.part, 'must not change design id');
    // Re-apply only geometric pose fields; all metadata fields stay intact.
    for (const key of ['part', 'at', 'rot', 'up', 'snot', 'rootAt', 'snap']) {
      if (Object.hasOwn(change.after, key)) part[key] = clone(change.after[key]);
      else delete part[key];
    }
    const orig = originalById.get(part.id);
    for (const key of ['color', 'module', 'group', 'subassembly', 'subassemblyAnchor', 'step', 'status', 'mount']) {
      if (Object.hasOwn(orig, key)) assert.deepEqual(part[key], orig[key], `metadata ${key} changed for ${part.id}`);
    }
  }
  assert.deepEqual(replayed.meta, baseModel.meta, 'model meta must be preserved');
  for (const key of ['modules', 'subassemblies', 'mechanisms', 'mounts', 'steps', 'format', 'version']) {
    if (Object.hasOwn(baseModel, key)) assert.deepEqual(replayed[key], baseModel[key], `model ${key} must be preserved`);
  }
  for (const part of baseModel.parts) {
    if (!memberSet.has(part.id)) {
      assert.deepEqual(replayed.parts.find((p) => p.id === part.id), part, `non-member ${part.id} mutated`);
    }
  }

  const report = validate(replayed, catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `replay strict errors: ${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);

  const baselineRecomp = clone(baseModel);
  recompute(baselineRecomp, catalog);
  const recomp = clone(replayed);
  recompute(recomp, catalog);
  assert.deepEqual(recomp.parts.map((p) => p.id), baseModel.parts.map((p) => p.id), 'recompute order preserved');
  for (let i = 0; i < replayed.parts.length; i += 1) {
    const part = replayed.parts[i];
    const rc = recomp.parts[i];
    const def = catalog.parts[part.part];
    assert.equal(boxSig(rc, def), boxSig(part, def), `recompute drifted boxes for ${part.id}`);
    assert.equal(rc.rot ?? 0, part.rot ?? 0, `recompute drifted rot for ${part.id}`);
    assert.equal(rc.up || '+y', part.up || '+y', `recompute drifted up for ${part.id}`);
    if (!memberSet.has(part.id)) {
      assert.equal(boxSig(rc, def), boxSig(baselineRecomp.parts[i], def), `non-member ${part.id} drifted under recompute`);
    }
  }
  return replayed;
}

function assertBoundaryPairsShape(trial, baseModel) {
  assert.ok(Array.isArray(trial.boundaryPairs) && trial.boundaryPairs.length > 0, 'feasible joint trial must expose boundaryPairs');
  const memberSet = new Set(trial.memberIds);
  const baseIds = new Set(baseModel.parts.map((p) => p.id));
  const seen = new Set();
  for (const pair of trial.boundaryPairs) {
    assert.ok(pair && typeof pair === 'object');
    assert.ok(trial.memberIds.includes(pair.memberId));
    assert.ok(!memberSet.has(pair.outsideId), 'outsideId must not be inside union');
    assert.ok(baseIds.has(pair.outsideId), 'outsideId must be a real model part');
    const key = `${pair.memberId}\u0000${pair.outsideId}`;
    assert.ok(!seen.has(key), 'boundary pairs must be unique per member/outside support');
    seen.add(key);
    assert.ok(Array.isArray(pair.before) && pair.before.length > 0, 'boundary before pairs required');
    assert.ok(Array.isArray(pair.after) && pair.after.length >= pair.before.length, 'boundary after pairs may not weaken');
    for (const end of [pair.before, pair.after]) {
      for (const conn of end) {
        assert.ok(conn && typeof conn === 'object');
        assert.ok(Number.isInteger(conn.stud) && conn.stud >= 0);
        assert.ok(Number.isInteger(conn.receptor) && conn.receptor >= 0);
        if (conn.under !== undefined) assert.equal(typeof conn.under, 'boolean');
      }
    }
  }
}

// ───────────────────────── 夹具 ─────────────────────────

/**
 * 验收核心拓扑：宽固定底板（41539 8x8）上两个独立 2x2 根（root1/root2，各自 snap base），
 * 由 2x4 桥板（span，snap root1 并同时压在 root2 上）物理交叉耦合；模块 podB 经 span 的 snap 子件
 * b1 → b2 附着。无单一 Phase37 snap 分支能完整覆盖 {root1,root2,...}。
 */
function buildBroadBridge(catalog, { mutate } = {}) {
  const base = { id: 'base', part: '41539', color: 71, at: [0, 0, 0], rot: 0, up: '+y', step: 1, status: 'confirmed' };
  const root1 = snapPart(base, catalog.parts['41539'], 18, {
    id: 'root1', part: '3022', color: 4, module: 'bridgeA', step: 2, status: 'inferred', rot: 0, up: '+y',
  }, catalog.parts['3022'], 0);
  root1.snap = { on: 'base', stud: 18, receptor: 0 };
  const root2 = snapPart(base, catalog.parts['41539'], 34, {
    id: 'root2', part: '3022', color: 2, module: 'bridgeA', step: 3, status: 'inferred', rot: 0, up: '+y',
  }, catalog.parts['3022'], 0);
  root2.snap = { on: 'base', stud: 34, receptor: 0 };
  const span = snapPart(root1, catalog.parts['3022'], 0, {
    id: 'span', part: '3020', color: 14, module: 'bridgeA', step: 4, status: 'inferred', rot: 0, up: '+y',
  }, catalog.parts['3020'], 0);
  span.snap = { on: 'root1', stud: 0, receptor: 0 };
  const b1 = snapPart(span, catalog.parts['3020'], 5, {
    id: 'b1', part: '3005', color: 72, module: 'podB', step: 5, status: 'inferred', rot: 0, up: '+y',
  }, catalog.parts['3005'], 0);
  b1.snap = { on: 'span', stud: 5, receptor: 0 };
  const b2 = snapPart(b1, catalog.parts['3005'], 0, {
    id: 'b2', part: '3024', color: 15, module: 'podB', step: 6, status: 'inferred', rot: 0, up: '+y',
  }, catalog.parts['3024'], 0);
  b2.snap = { on: 'b1', stud: 0, receptor: 0 };
  const model = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'phase38-joint-broad', front: '+z', customMetadata: { keep: true }, note: 'immutable' },
    parts: [base, root1, root2, span, b1, b2],
    modules: [
      { id: 'bridgeA', label: '桥接模块', parts: ['root1', 'root2', 'span'] },
      { id: 'podB', label: '附着模块', parts: ['b1', 'b2'] },
    ],
    steps: mkSteps(6),
  };
  if (mutate) mutate(model);
  return model;
}

/**
 * 两个不同外部支撑（baseL/baseR）的多支撑夹具：legL/legR 各自扣在独立支撑上，由 span 跨接，
 * podB 附着在 span 上。宽支撑时 +1x 同时保持两处支撑并改索引；窄右支撑时 +1x 丢失右支撑。
 */
function buildTwoSupportBridge(catalog, { narrowRight = false } = {}) {
  const ground = { id: 'ground', part: '3007', color: 72, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const baseL = { id: 'baseL', part: '3004', color: 1, at: [0, 3, 0], step: 2, status: 'confirmed' };
  const baseR = { id: 'baseR', part: narrowRight ? '3005' : '3004', color: 1, at: [3, 3, 0], step: 2, status: 'confirmed' };
  const legL = snapPart(baseL, catalog.parts['3004'], 0, {
    id: 'legL', part: '3005', color: 4, module: 'bridge', step: 3, status: 'inferred',
  }, catalog.parts['3005'], 0);
  legL.snap = { on: 'baseL', stud: 0, receptor: 0 };
  const legR = snapPart(baseR, catalog.parts[narrowRight ? '3005' : '3004'], 0, {
    id: 'legR', part: '3005', color: 4, module: 'bridge', step: 3, status: 'inferred',
  }, catalog.parts['3005'], 0);
  legR.snap = { on: 'baseR', stud: 0, receptor: 0 };
  const span = snapPart(legL, catalog.parts['3005'], 0, {
    id: 'span', part: '3710', color: 14, module: 'bridge', step: 4, status: 'inferred',
  }, catalog.parts['3710'], 0);
  span.snap = { on: 'legL', stud: 0, receptor: 0 };
  const b1 = snapPart(span, catalog.parts['3710'], 1, {
    id: 'b1', part: '3005', color: 2, module: 'podB', step: 5, status: 'inferred',
  }, catalog.parts['3005'], 0);
  b1.snap = { on: 'span', stud: 1, receptor: 0 };
  const b2 = snapPart(b1, catalog.parts['3005'], 0, {
    id: 'b2', part: '3024', color: 15, module: 'podB', step: 6, status: 'inferred',
  }, catalog.parts['3024'], 0);
  b2.snap = { on: 'b1', stud: 0, receptor: 0 };
  return {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'phase38-joint-two-support' },
    parts: [ground, baseL, baseR, legL, legR, span, b1, b2],
    modules: [
      { id: 'bridge', label: '双支撑桥', parts: ['legL', 'legR', 'span'] },
      { id: 'podB', label: '附着模块', parts: ['b1', 'b2'] },
    ],
    steps: mkSteps(6),
  };
}

/** D/F01 拓扑：塔身 module:tower=[t1,t2]，端点 module:tip=[tip] 经 snap 附着在 t2 上。 */
function buildTowerWithTip(catalog, stud = 8) {
  const base = { id: 'base', part: '3007', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1, status: 'confirmed' };
  const t1 = {
    ...snapPart(base, catalog.parts['3007'], stud, { id: 't1', part: '3001', color: 4, rot: 0, up: '+y' }, catalog.parts['3001'], 0),
    step: 2, module: 'tower', snap: { on: 'base', stud, receptor: 0 },
  };
  const t2 = {
    ...snapPart(t1, catalog.parts['3001'], 0, { id: 't2', part: '3003', color: 5, rot: 0, up: '+y' }, catalog.parts['3003'], 0),
    step: 3, module: 'tower', snap: { on: 't1', stud: 0, receptor: 0 },
  };
  const tip = {
    ...snapPart(t2, catalog.parts['3003'], 1, { id: 'tip', part: '3024', color: 14, rot: 0, up: '+y' }, catalog.parts['3024'], 0),
    step: 4, module: 'tip', snap: { on: 't2', stud: 1, receptor: 0 },
  };
  return {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'phase38-joint-tower' },
    parts: [base, t1, t2, tip],
    modules: [
      { id: 'tower', label: '塔身', parts: ['t1', 't2'] },
      { id: 'tip', label: '端点', parts: ['tip'] },
    ],
    steps: mkSteps(4),
  };
}

/** 无关滑动机构（removable drawer）的扫掠路径夹具（改编 G11），附加 module:tip 形成联合闭包。 */
function buildSlideSweepJoint(catalog) {
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const hatch = { id: 'hatch', part: '3005', color: 2, at: [0, 3, 0], step: 2, status: 'confirmed' };
  const a = snapPart(base, catalog.parts['3007'], 8, {
    id: 'a', part: '3004', color: 4, module: 'tower', step: 2, status: 'inferred',
  }, catalog.parts['3004'], 0);
  a.snap = { on: 'base', stud: 8, receptor: 0 };
  const b = snapPart(a, catalog.parts['3004'], 1, {
    id: 'b', part: '3024', color: 14, module: 'tower', step: 2, status: 'inferred',
  }, catalog.parts['3024'], 0);
  b.snap = { on: 'a', stud: 1, receptor: 0 };
  const c = snapPart(b, catalog.parts['3024'], 0, {
    id: 'c', part: '3005', color: 72, module: 'tip', step: 3, status: 'inferred',
  }, catalog.parts['3005'], 0);
  c.snap = { on: 'b', stud: 0, receptor: 0 };
  const d = snapPart(c, catalog.parts['3005'], 0, {
    id: 'd', part: '3024', color: 15, module: 'tip', step: 4, status: 'inferred',
  }, catalog.parts['3024'], 0);
  d.snap = { on: 'c', stud: 0, receptor: 0 };
  return {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'phase38-joint-sweep' },
    parts: [base, hatch, a, b, c, d],
    modules: [
      { id: 'tower', parts: ['a', 'b'] },
      { id: 'tip', parts: ['c', 'd'] },
    ],
    mechanisms: [{ id: 'drawer', type: 'removable', parts: ['hatch'], offset: [3, 0, 0], evidence: ['open-photo'] }],
    steps: mkSteps(4),
  };
}

// ───────────────────────── 测试 ─────────────────────────

test('J01. positive broad-base two-root bridge + attached module B: true multi-component moves and quarter-turns with complete multi-point boundaryPairs and strict replay', () => {
  const model = buildBroadBridge(catalog);
  strictBaseline(model, 'broad bridge');
  const closure = resolveJointClosure(model, 'module:bridgeA');
  assert.equal(closure.ok, true);
  assert.deepEqual(closure.seedMemberIds, ['root1', 'root2', 'span']);
  assert.deepEqual(closure.addedMemberIds, ['b1', 'b2']);
  assert.deepEqual(closure.memberIds, ['b1', 'b2', 'root1', 'root2', 'span']);
  assert.deepEqual(closure.componentIds, ['module:bridgeA', 'module:podB']);
  assert.equal(closure.expanded, true);
  assert.deepEqual(closure.blockers, []);
  assert.deepEqual(closure.steps, [
    { kind: 'snap-child', fromId: 'span', partId: 'b1', componentId: 'module:podB' },
    { kind: 'unit-member', fromId: 'b1', partId: 'b2', componentId: 'module:podB' },
  ]);

  const requests = [{ groupId: 'module:bridgeA', source: 'module', memberIds: closure.memberIds, seedMemberIds: closure.seedMemberIds }];
  const r = trialJointCorrections(model, catalog, requests);
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
  assert.equal(r.stats.format, JOINT_TRIALS_FORMAT);
  assert.equal(r.stats.budget, 24);
  assert.equal(r.stats.requestedGroups, 1);
  assert.equal(r.stats.eligibleGroups, 1);
  assert.ok(r.stats.evaluated > 0 && r.stats.evaluated <= 24);
  assert.equal(r.trials.length, r.stats.evaluated);
  assert.equal(r.stats.byStatus.feasible, r.trials.filter((t) => t.status === 'feasible').length);
  assert.ok(r.stats.byStatus.feasible > 0);
  assert.ok(r.trials.some((t) => t.kind === 'move' && t.status === 'feasible'));
  for (const rot of [90, 180, 270]) {
    assert.ok(
      r.trials.some((t) => t.kind === 'rotate' && t.rotation === rot && t.status === 'feasible'),
      `must find feasible ${rot}-degree quarter-turn of the rigid union`
    );
  }

  // Verify every feasible trial independently: complete changes, immutable metadata, strict replay, boundary pairs.
  for (const t of r.trials.filter((x) => x.status === 'feasible')) {
    replayJointAndVerify(model, t, closure.memberIds);
    assertBoundaryPairsShape(t, model);
    const supports = new Map(t.boundaryPairs.map((bp) => [`${bp.memberId}->${bp.outsideId}`, bp]));
    for (const rootId of ['root1', 'root2']) {
      const bp = supports.get(`${rootId}->base`);
      assert.ok(bp, `${t.trialId}: missing boundary pair for ${rootId}->base`);
      assert.equal(bp.before.length, 4, `${rootId}: expected 4 multi-point contacts before`);
      assert.equal(bp.after.length, 4, `${rootId}: expected 4 multi-point contacts after`);
    }
    assert.equal(t.supportCount, 2, 'two external attachment interfaces must both be rematched');
  }

  // A concrete translation moves every union member (including attached podB) by the same rigid vector.
  const move = r.trials.find((t) => t.kind === 'move' && t.status === 'feasible');
  assert.ok(move);
  const spanBefore = model.parts.find((p) => p.id === 'span').at;
  const spanAfter = move.changes.find((c) => c.partId === 'span').after.at;
  const delta = [spanAfter[0] - spanBefore[0], spanAfter[1] - spanBefore[1], spanAfter[2] - spanBefore[2]];
  assert.notDeepEqual(delta, [0, 0, 0]);
  for (const id of closure.memberIds) {
    const before = model.parts.find((p) => p.id === id).at;
    const after = move.changes.find((c) => c.partId === id).after.at;
    assert.deepEqual([after[0] - before[0], after[1] - before[1], after[2] - before[2]], delta, `${id} must translate rigidly with the union`);
  }

  // A concrete quarter-turn changes orientation for every member (even pivot members stay listed) and shifts alternate receptor indices.
  const rot90 = r.trials.find((t) => t.kind === 'rotate' && t.rotation === 90 && t.status === 'feasible');
  assert.ok(rot90);
  for (const c of rot90.changes) {
    assert.equal(c.after.rot, ((c.before.rot + 90) % 360), `${c.partId} must rotate by exactly 90 degrees`);
  }
  const root1Bp = rot90.boundaryPairs.find((bp) => bp.memberId === 'root1');
  const beforeKeys = root1Bp.before.map((c) => `${c.stud}:${c.receptor}`).sort();
  const afterKeys = root1Bp.after.map((c) => `${c.stud}:${c.receptor}`).sort();
  assert.notDeepEqual(afterKeys, beforeKeys, 'quarter-turn must validate alternate connector indices on both ends');
  assert.equal(root1Bp.after.length, 4);

  // Phase 37 cannot solve this case: native module:A omits external snap dependent podB; full union is forged membership.
  const r37Seed = trialGroupCorrections(model, catalog, [{ groupId: 'module:bridgeA', memberIds: closure.seedMemberIds }], { maxTrials: 24 });
  assert.equal(r37Seed.ok, true);
  assert.equal(r37Seed.trials.length, 0, 'Phase37 must not silently drop attached podB');
  assert.ok(r37Seed.exclusions.some((e) => e.code === 'incomplete-snap-descendants' && e.partId === 'b1'));
  const r37Union = trialGroupCorrections(model, catalog, [{ groupId: 'module:bridgeA', memberIds: closure.memberIds }]);
  assert.equal(r37Union.ok, false, 'Phase37 must reject forged module membership');
  assert.equal(r37Union.trials.length, 0);
  assert.ok(r37Union.errors.some((e) => e.code === 'forged-group-membership'));
});

test('J02. positive two different supports (baseL/baseR): simultaneous alternate-index rematch and lost secondary support rejection', () => {
  const model = buildTwoSupportBridge(catalog);
  strictBaseline(model, 'two-support bridge');
  const closure = resolveJointClosure(model, 'module:bridge');
  assert.equal(closure.ok, true);
  assert.deepEqual(closure.addedMemberIds, ['b1', 'b2']);
  assert.deepEqual(closure.memberIds, ['b1', 'b2', 'legL', 'legR', 'span']);
  assert.deepEqual(closure.componentIds, ['module:bridge', 'module:podB']);
  assert.equal(closure.expanded, true);
  assert.deepEqual(closure.blockers, []);

  const requests = [{ groupId: 'module:bridge', memberIds: closure.memberIds, seedMemberIds: closure.seedMemberIds }];
  const r = trialJointCorrections(model, catalog, requests, { maxTrials: 24 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
  const feasible = r.trials.filter((t) => t.status === 'feasible');
  assert.ok(feasible.length > 0, 'multi-support consistent move must be feasible');
  for (const t of feasible) {
    replayJointAndVerify(model, t, closure.memberIds);
    assertBoundaryPairsShape(t, model);
    const supports = t.boundaryPairs.map((bp) => `${bp.memberId}->${bp.outsideId}`).sort();
    assert.deepEqual(supports, ['legL->baseL', 'legR->baseR'], 'both distinct supports must remain present');
    const legL = t.boundaryPairs.find((bp) => bp.memberId === 'legL');
    const legR = t.boundaryPairs.find((bp) => bp.memberId === 'legR');
    assert.equal(legL.before.length, 1);
    assert.equal(legL.after.length, 1);
    assert.equal(legR.before.length, 1);
    assert.equal(legR.after.length, 1);
    assert.equal(legL.after[0].stud, 1, 'legL must rematch to alternate stud index');
    assert.equal(legR.after[0].stud, 1, 'legR must rematch to alternate stud index simultaneously');
    assert.equal(t.supportCount, 2);
  }
  const move = feasible.find((t) => t.kind === 'move'
    && t.changes.find((c) => c.partId === 'legL').after.at[0] === 1
    && t.changes.find((c) => c.partId === 'legR').after.at[0] === 4);
  assert.ok(move, 'consistent +1x move must keep both baseL and baseR supports');
  assert.equal(move.changes.find((c) => c.partId === 'legL').after.snap.stud, 1);
  assert.equal(move.changes.find((c) => c.partId === 'legR').after.snap.stud, 1);
  assert.equal(move.changes.find((c) => c.partId === 'b1').after.at[0], model.parts.find((p) => p.id === 'b1').at[0] + 1);

  // Narrow right support: +1x would lose the secondary support; candidate MUST be rejected non-vacuously.
  const narrow = buildTwoSupportBridge(catalog, { narrowRight: true });
  strictBaseline(narrow, 'two-support narrow');
  const closureN = resolveJointClosure(narrow, 'module:bridge');
  assert.equal(closureN.ok, true);
  assert.deepEqual(closureN.memberIds, closure.memberIds);
  const rLost = trialJointCorrections(narrow, catalog, [{ groupId: 'module:bridge', memberIds: closureN.memberIds }], { maxTrials: 24 });
  assert.equal(rLost.ok, true);
  assert.deepEqual(rLost.errors, []);
  assert.equal(rLost.stats.byStatus.feasible, 0, 'lost secondary support may never be accepted');
  const lostMove = rLost.trials.find((t) => t.kind === 'move'
    && t.changes.find((c) => c.partId === 'legL').after.at[0] === 1
    && t.changes.find((c) => c.partId === 'legR').after.at[0] === 4);
  assert.ok(lostMove, '+1x candidate reaching lost support must be evaluated non-vacuously');
  assert.equal(lostMove.status, 'rejected');
  assert.match(lostMove.reasons.join(' '), /lost-external-support|boundary-snap-unresolvable|weakened-external-contact/);
});

test('J03. mechanism-related closure members are protected and never trialed', () => {
  const model = buildTowerWithTip(catalog);
  model.mechanisms = [{ id: 'hatch', type: 'removable', parts: ['tip'], offset: [0, 3, 0], evidence: ['p1'] }];
  strictBaseline(model, 'mechanism tower');
  const closure = resolveJointClosure(model, 'module:tower');
  assert.equal(closure.ok, true);
  assert.ok(closure.blockers.some((b) => b.code === 'mechanism-intersection'),
    `expected mechanism blocker, got ${JSON.stringify(closure.blockers)}`);
  const requests = [{
    groupId: 'module:tower', source: 'module', memberIds: closure.memberIds, seedMemberIds: closure.seedMemberIds,
    blockers: [], locked: false, expanded: true,
  }];
  const r = trialJointCorrections(model, catalog, requests, { maxTrials: 8 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
  assert.equal(r.trials.length, 0, 'blocked mechanism union must never be trialed');
  assert.equal(r.stats.evaluated, 0);
  assert.ok(r.exclusions.some((e) => e.code === 'joint-closure-blocked' && /mechanism-intersection/.test(e.msg)),
    `expected mechanism blocker exclusion, got ${JSON.stringify(r.exclusions)}`);
  // Request-supplied empty blockers must not authorize the trial.
  assert.equal(r.stats.byStatus.feasible, 0);
});

test('J04. collision along unrelated slide mechanism swept path (statically clear) is rejected; alternative move remains feasible', () => {
  const model = buildSlideSweepJoint(catalog);
  strictBaseline(model, 'slide sweep joint');
  const closure = resolveJointClosure(model, 'module:tower');
  assert.equal(closure.ok, true);
  assert.deepEqual(closure.memberIds, ['a', 'b', 'c', 'd']);
  assert.deepEqual(closure.addedMemberIds, ['c', 'd']);
  assert.deepEqual(closure.blockers, []);

  const requests = [{ groupId: 'module:tower', memberIds: closure.memberIds, seedMemberIds: closure.seedMemberIds }];
  const r = trialJointCorrections(model, catalog, requests, { maxTrials: 40 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);

  const blocked = r.trials.find((t) => t.kind === 'move'
    && t.changes.find((c) => c.partId === 'a').after.at[0] === 3
    && t.changes.find((c) => c.partId === 'a').after.at[2] === 0);
  assert.ok(blocked, 'statically clear move into unrelated mechanism swept path must be evaluated');
  assert.equal(blocked.status, 'rejected');
  assert.match(blocked.reasons.join(' '), /new-structural-error:(mech-collision|mech-clearance)/);

  // Prove static 3D collision alone misses this: moved group does not collide with baseline hatch pose.
  const hatch = model.parts.find((p) => p.id === 'hatch');
  const hatchDef = catalog.parts[hatch.part];
  const hatchBox = partBoxes(hatch, hatchDef);
  const hatchConn = partConnectors(hatch, hatchDef);
  for (const change of blocked.changes) {
    const moved = { ...model.parts.find((p) => p.id === change.partId), ...clone(change.after) };
    const def = catalog.parts[moved.part];
    const hit = partsCollide(moved, def, partBoxes(moved, def), hatch, hatchDef, hatchBox, {
      connA: partConnectors(moved, def), connB: hatchConn,
    });
    assert.ok(!hit, `expected static clearance for ${moved.id}`);
  }

  const clear = r.trials.find((t) => t.kind === 'move' && t.status === 'feasible'
    && t.changes.find((c) => c.partId === 'a').after.at[0] === 5
    && t.changes.find((c) => c.partId === 'a').after.at[2] === 0);
  assert.ok(clear, 'move away from swept path must remain feasible');
  replayJointAndVerify(model, clear, closure.memberIds);
  assertBoundaryPairsShape(clear, model);
});

test('J05. negative forgery: forged/truncated/expanded-membership, seed mismatch, source/conflict, unknown seed, and untrusted request metadata', () => {
  const model = buildBroadBridge(catalog);
  const closure = resolveJointClosure(model, 'module:bridgeA');
  const full = closure.memberIds;
  const baseReq = { groupId: 'module:bridgeA', memberIds: full, seedMemberIds: closure.seedMemberIds };

  // 1) Invalid arbitrary prefix
  const rPrefix = trialJointCorrections(model, catalog, [{ groupId: 'custom:bridgeA', memberIds: ['b1', 'b2'] }]);
  assert.equal(rPrefix.ok, false);
  assert.equal(rPrefix.trials.length, 0);
  assert.ok(rPrefix.errors.some((e) => e.code === 'invalid-group-request'));

  // 2) Unknown natural seed -> explicit error, no trial
  const rUnknown = trialJointCorrections(model, catalog, [{ groupId: 'module:ghost', memberIds: full }]);
  assert.equal(rUnknown.ok, false);
  assert.equal(rUnknown.trials.length, 0);
  assert.ok(rUnknown.errors.some((e) => /group-id-unknown/.test(e.code)));

  // 3) Source disagrees with groupId prefix
  const rSource = trialJointCorrections(model, catalog, [{ ...baseReq, source: 'branch' }]);
  assert.equal(rSource.ok, false);
  assert.equal(rSource.trials.length, 0);
  assert.ok(rSource.errors.some((e) => e.code === 'invalid-group-request'));

  // 4) Removal of union members (truncated closure)
  for (const omitted of ['b2', 'root2', 'span']) {
    const r = trialJointCorrections(model, catalog, [{ groupId: 'module:bridgeA', memberIds: full.filter((id) => id !== omitted) }]);
    assert.equal(r.ok, false, `omitting ${omitted} must be rejected`);
    assert.equal(r.trials.length, 0);
    assert.ok(r.errors.some((e) => e.code === 'forged-group-membership'), `omitting ${omitted}: ${JSON.stringify(r.errors)}`);
  }

  // 5) Addition of unrelated members
  const rExtra = trialJointCorrections(model, catalog, [{ groupId: 'module:bridgeA', memberIds: [...full, 'base'] }]);
  assert.equal(rExtra.ok, false);
  assert.equal(rExtra.trials.length, 0);
  assert.ok(rExtra.errors.some((e) => e.code === 'forged-group-membership'));
  const rGhostMember = trialJointCorrections(model, catalog, [{ groupId: 'module:bridgeA', memberIds: [...full, 'ghost'] }]);
  assert.equal(rGhostMember.ok, false);
  assert.equal(rGhostMember.trials.length, 0);

  // 6) Spoofed original seed member ids
  for (const forgedSeed of [['root1'], ['root1', 'root2'], closure.memberIds]) {
    const r = trialJointCorrections(model, catalog, [{ groupId: 'module:bridgeA', memberIds: full, seedMemberIds: forgedSeed }]);
    assert.equal(r.ok, false, `forged seed ${JSON.stringify(forgedSeed)} must be rejected`);
    assert.equal(r.trials.length, 0);
    assert.ok(r.errors.some((e) => e.code === 'forged-group-membership'));
  }

  // 7) Duplicate / conflicting requests and malformed member lists fail closed
  const rDupMember = trialJointCorrections(model, catalog, [{ groupId: 'module:bridgeA', memberIds: [...full, 'root1'] }]);
  assert.equal(rDupMember.ok, false);
  assert.equal(rDupMember.trials.length, 0);
  const rConflict = trialJointCorrections(model, catalog, [
    { groupId: 'module:bridgeA', memberIds: full.filter((id) => id !== 'b2') },
    { groupId: 'module:bridgeA', memberIds: full.filter((id) => id !== 'b1') },
  ]);
  assert.equal(rConflict.ok, false);
  assert.equal(rConflict.trials.length, 0);
  assert.ok(rConflict.errors.some((e) => e.code === 'conflicting-group-request'));
  assert.ok(rConflict.errors.some((e) => e.code === 'forged-group-membership'));

  // 8) Request cannot authorize forged pose/data through extra fields; valid request with extra junk still yields only computed poses.
  const rJunk = trialJointCorrections(model, catalog, [{
    ...baseReq,
    locked: false,
    blockers: [],
    expanded: true,
    changes: [{ partId: 'base', after: { at: [99, 99, 99], rot: 45 } }],
    after: { at: [99, 99, 99], rot: 45 },
    skipMembership: true,
  }], { maxTrials: 2 });
  assert.equal(rJunk.ok, true);
  assert.deepEqual(rJunk.errors, []);
  for (const t of rJunk.trials) {
    replayJointAndVerify(model, t, full);
    assert.ok(t.changes.every((c) => c.partId !== 'base'));
  }

  // 9) Un-expanded natural seed is not a joint request
  const rTowerOnly = trialJointCorrections(model, catalog, [{ groupId: 'module:podB', memberIds: ['b1', 'b2'] }]);
  // podB has no snap descendants and no intersecting unit expansion -> genuine expansion false
  assert.equal(rTowerOnly.ok, true);
  assert.equal(rTowerOnly.trials.length, 0);
  assert.ok(rTowerOnly.exclusions.some((e) => e.code === 'joint-not-expanded'));
});

test('J06. negative snap drift: baseline snap index drifting from real geometry rejects the group before any trial', () => {
  const model = buildBroadBridge(catalog, {
    mutate(m) {
      const root2 = m.parts.find((p) => p.id === 'root2');
      root2.snap.stud = 33; // geometry stays at [4,1,2] (studs 34/35/42/43); declared index drifts
    },
  });
  assert.equal(validate(model, catalog, STRICT_OPTS).ok, true, 'drift fixture baseline still validates');
  const closure = resolveJointClosure(model, 'module:bridgeA');
  assert.equal(closure.ok, true);
  assert.deepEqual(closure.blockers, []);
  const r = trialJointCorrections(model, catalog, [{ groupId: 'module:bridgeA', memberIds: closure.memberIds }], { maxTrials: 8 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
  assert.equal(r.trials.length, 0);
  assert.equal(r.stats.evaluated, 0);
  assert.ok(r.exclusions.some((e) => e.code === 'baseline-snap-index-broken' && e.partId === 'root2'),
    `expected baseline-snap-index-broken, got ${JSON.stringify(r.exclusions)}`);
});

test('J07. negative manual/observation/affected-group locks and request flags cannot be bypassed', () => {
  const mk = () => buildBroadBridge(catalog);
  const makeReq = (m, extra = {}) => [{
    groupId: 'module:bridgeA',
    memberIds: resolveJointClosure(m, 'module:bridgeA').memberIds,
    locked: false,
    ...extra,
  }];

  // 1) Member manualLock flag with request claiming locked:false
  {
    const m = mk();
    m.parts.find((p) => p.id === 'root2').manualLock = true;
    const r = trialJointCorrections(m, catalog, makeReq(m), { maxTrials: 4 });
    assert.equal(r.ok, true);
    assert.equal(r.trials.length, 0);
    assert.equal(r.stats.lockedExcluded, 1);
    assert.ok(r.exclusions.some((e) => e.code === 'group-locked' && e.partId === 'root2'));
  }

  // 2) Hidden model.meta.manualLocks
  {
    const m = mk();
    m.meta.manualLocks = ['b1'];
    const r = trialJointCorrections(m, catalog, makeReq(m), { maxTrials: 4 });
    assert.equal(r.trials.length, 0);
    assert.ok(r.exclusions.some((e) => e.code === 'group-locked' && e.partId === 'b1'));
  }

  // 3) Confirmed/protected status on a member
  {
    const m = mk();
    m.parts.find((p) => p.id === 'span').protected = true;
    const r = trialJointCorrections(m, catalog, makeReq(m), { maxTrials: 4 });
    assert.equal(r.trials.length, 0);
    assert.ok(r.exclusions.some((e) => e.code === 'group-locked' && e.partId === 'span'));
  }

  // 4) Observation user-confirmed lockedFacts (hidden user lock) must be honored without review/location inputs
  {
    const m = mk();
    const observations = { lockedFacts: [{ key: 'user-root2', authority: 'user-confirmed', partIds: ['root2'] }] };
    const r = trialJointCorrections(m, catalog, makeReq(m), { maxTrials: 4, observations });
    assert.equal(r.ok, true);
    assert.equal(r.trials.length, 0);
    assert.equal(r.stats.lockedExcluded, 1);
    assert.ok(r.exclusions.some((e) => e.code === 'group-locked' && e.partId === 'root2'));
  }

  // 5) Non-user-confirmed lockedFacts must NOT falsely lock
  {
    const m = mk();
    const observations = { lockedFacts: [{ key: 'inferred-root2', authority: 'inferred', partIds: ['root2'] }] };
    const r = trialJointCorrections(m, catalog, makeReq(m), { maxTrials: 2, observations });
    assert.equal(r.ok, true);
    assert.equal(r.stats.lockedExcluded, 0);
    assert.ok(r.trials.length > 0);
    assert.ok(r.trials.some((t) => t.status === 'feasible'));
  }

  // 6) Affected component-level lock (module:podB merged in union) blocks request module:bridgeA
  {
    const m = mk();
    m.meta.lockedGroupIds = ['module:podB'];
    const r = trialJointCorrections(m, catalog, makeReq(m), { maxTrials: 4 });
    assert.equal(r.ok, true);
    assert.equal(r.trials.length, 0);
    assert.equal(r.stats.lockedExcluded, 1);
    assert.ok(r.exclusions.some((e) => e.code === 'group-locked' && /module:podB/.test(e.msg)), JSON.stringify(r.exclusions));
  }

  // 7) Affected branch ancestor lock on the natural root
  {
    const m = mk();
    m.meta.protectedGroupIds = ['branch:root1'];
    const r = trialJointCorrections(m, catalog, makeReq(m), { maxTrials: 4 });
    assert.equal(r.trials.length, 0);
    assert.equal(r.stats.lockedExcluded, 1);
    assert.ok(r.exclusions.some((e) => e.code === 'group-locked'));
  }

  // 8) Request locked:true / selected:false
  {
    const m = mk();
    const rLock = trialJointCorrections(m, catalog, makeReq(m, { locked: true }), { maxTrials: 4 });
    assert.equal(rLock.ok, true);
    assert.equal(rLock.trials.length, 0);
    assert.equal(rLock.stats.lockedExcluded, 1);
    assert.ok(rLock.exclusions.some((e) => e.code === 'group-locked'));
    const rUnsel = trialJointCorrections(m, catalog, makeReq(m, { selected: false }), { maxTrials: 4 });
    assert.equal(rUnsel.trials.length, 0);
    assert.ok(rUnsel.exclusions.some((e) => e.code === 'group-not-selected'));
  }

  // 9) Phase37 public options cannot inject skip flags or bypass membership/locks.
  {
    const m = mk();
    m.parts.find((p) => p.id === 'root2').manualLock = true;
    const req = [{ groupId: 'module:bridgeA', memberIds: resolveJointClosure(m, 'module:bridgeA').seedMemberIds, locked: false }];
    const r37 = trialGroupCorrections(m, catalog, req, {
      maxTrials: 4, strictBoundaryMode: false, skipLocks: true, allowLocked: true, allowForged: true,
    });
    assert.equal(r37.trials.length, 0);
    assert.ok(r37.exclusions.some((e) => e.code === 'group-locked' || e.code === 'incomplete-snap-descendants'));
    const forged = trialGroupCorrections(m, catalog, [{
      groupId: 'module:bridgeA', memberIds: resolveJointClosure(m, 'module:bridgeA').memberIds,
    }], { skipMembership: true, allowForged: true });
    assert.equal(forged.ok, false);
    assert.equal(forged.trials.length, 0);
    assert.ok(forged.errors.some((e) => e.code === 'forged-group-membership'));
  }
});

test('J08. negative invalid pose, unverified physical constraints, and accidental loose engagement', () => {
  // 1) Invalid baseline pose (rot=45) fails closed before any trial.
  {
    const m = buildBroadBridge(catalog);
    m.parts.find((p) => p.id === 'root1').rot = 45;
    const r = trialJointCorrections(m, catalog, [{ groupId: 'module:bridgeA', memberIds: ['b1', 'b2', 'root1', 'root2', 'span'] }]);
    assert.equal(r.ok, false);
    assert.equal(r.trials.length, 0);
    assert.equal(r.stats.evaluated, 0);
    assert.ok(r.errors.some((e) => e.code === 'baseline-invalid'));
    assert.ok((r.stats.baseline?.errorCodes || []).includes('rot'));
  }

  // 2) Uncertain member status = unverified physical constraint: all candidates stay unverified, never feasible.
  {
    const m = buildBroadBridge(catalog);
    m.parts.find((p) => p.id === 'b2').status = 'uncertain';
    assert.equal(validate(m, catalog, STRICT_OPTS).ok, true);
    const closure = resolveJointClosure(m, 'module:bridgeA');
    assert.equal(closure.ok, true);
    const r = trialJointCorrections(m, catalog, [{ groupId: 'module:bridgeA', memberIds: closure.memberIds }], { maxTrials: 4 });
    assert.equal(r.ok, true);
    assert.deepEqual(r.errors, []);
    assert.equal(r.stats.byStatus.feasible, 0);
    assert.equal(r.stats.byStatus.unverified, r.trials.length);
    assert.ok(r.trials.length > 0);
    for (const t of r.trials) {
      assert.equal(t.status, 'unverified');
      assert.match(t.reasons.join(' '), /baseline-affected-part-unverified/);
    }
  }

  // 3) Unverified baseline recompute constraint (unrelated broken snap) makes all trials unverified, never feasible.
  {
    const m = buildBroadBridge(catalog);
    m.parts.push({
      id: 'brokenOther', part: '3005', color: 72, at: [7, 1, 7], rot: 0, up: '+y', step: 5, status: 'inferred',
      snap: { on: 'base', stud: 999, receptor: 0 },
    });
    assert.equal(validate(m, catalog, STRICT_OPTS).ok, true);
    const closure = resolveJointClosure(m, 'module:bridgeA');
    assert.equal(closure.ok, true);
    const r = trialJointCorrections(m, catalog, [{ groupId: 'module:bridgeA', memberIds: closure.memberIds }], { maxTrials: 4 });
    assert.equal(r.ok, true);
    assert.equal(r.stats.byStatus.feasible, 0);
    assert.equal(r.stats.byStatus.unverified, r.trials.length);
    for (const t of r.trials) {
      assert.equal(t.status, 'unverified');
      assert.match(t.reasons.join(' '), /baseline-recompute-failed/);
    }
  }

  // 4) Accidental loose engagement with an external part must never be counted as a rigid support.
  {
    const clean = buildBroadBridge(catalog);
    const cleanR = trialJointCorrections(clean, catalog, [{
      groupId: 'module:bridgeA', memberIds: resolveJointClosure(clean, 'module:bridgeA').memberIds,
    }], { maxTrials: 4 });
    assert.ok(cleanR.stats.byStatus.feasible > 0, 'clean control must be feasible');

    const m = buildBroadBridge(catalog);
    const span = m.parts.find((p) => p.id === 'span');
    const loose = snapPart(span, catalog.parts['3020'], 0, {
      id: 'loose', part: '3024', color: 1, step: 5, status: 'inferred',
    }, catalog.parts['3024'], 0);
    loose.allowFloat = true;
    loose.at = [loose.at[0], loose.at[1] + 0.1, loose.at[2]];
    delete loose.snap;
    m.parts.push(loose);
    assert.equal(validate(m, catalog, STRICT_OPTS).ok, true, 'loose fixture baseline validates');
    const closure = resolveJointClosure(m, 'module:bridgeA');
    assert.equal(closure.ok, true);
    const r = trialJointCorrections(m, catalog, [{ groupId: 'module:bridgeA', memberIds: closure.memberIds }], { maxTrials: 4 });
    assert.equal(r.ok, true);
    assert.deepEqual(r.errors, []);
    assert.equal(r.trials.length, 0);
    assert.equal(r.stats.byStatus.feasible, 0);
    assert.ok(r.exclusions.some((e) => e.code === 'loose-external-engagement' && e.partId === 'span'),
      `expected loose-external-engagement, got ${JSON.stringify(r.exclusions)}`);
  }
});

test('J09. zero/invalid budget, fairness, determinism, immutable inputs and metadata', () => {
  const model = buildBroadBridge(catalog);
  const closure = resolveJointClosure(model, 'module:bridgeA');
  const reqs = [{ groupId: 'module:bridgeA', memberIds: closure.memberIds, seedMemberIds: closure.seedMemberIds }];
  const obs = { lockedFacts: [] };
  const snapshot = JSON.stringify({ model, catalog, reqs, obs });

  // 1) Zero budget: no trials, zero actual evals, honest truncation warnings.
  const rZero = trialJointCorrections(model, catalog, reqs, { maxTrials: 0, observations: obs });
  assert.equal(rZero.ok, true);
  assert.deepEqual(rZero.errors, []);
  assert.equal(rZero.stats.format, JOINT_TRIALS_FORMAT);
  assert.equal(rZero.stats.budget, 0);
  assert.equal(rZero.stats.evaluated, 0);
  assert.equal(rZero.trials.length, 0);
  assert.ok(rZero.warnings.some((w) => w.code === 'trial-budget-zero'));
  assert.ok(rZero.stats.truncated > 0);

  // 2) Invalid budgets fail closed.
  for (const bad of [-1, 101, 1.5, '5', NaN, null]) {
    const rBad = trialJointCorrections(model, catalog, reqs, { maxTrials: bad, observations: obs });
    assert.equal(rBad.ok, false, `maxTrials=${String(bad)} must fail closed`);
    assert.equal(rBad.trials.length, 0);
    assert.equal(rBad.stats.evaluated, 0);
    assert.ok(rBad.errors.some((e) => e.code === 'invalid-max-trials'));
  }

  // 3) Default budget 24 is stable and counts actual evaluations only.
  const rDefault = trialJointCorrections(model, catalog, reqs);
  assert.equal(rDefault.ok, true);
  assert.equal(rDefault.stats.budget, 24);
  assert.equal(rDefault.stats.evaluated, rDefault.trials.length);
  assert.ok(rDefault.stats.evaluated > 0 && rDefault.stats.evaluated <= 24);
  assert.equal(rDefault.stats.byStatus.rejected + rDefault.stats.byStatus.feasible + rDefault.stats.byStatus.unverified, rDefault.stats.evaluated);

  // 4) Max allowed 100 budget; all queued candidates in range are evaluated, nothing silently dropped.
  const r100 = trialJointCorrections(model, catalog, reqs, { maxTrials: 100, observations: obs });
  assert.equal(r100.ok, true);
  assert.equal(r100.stats.budget, 100);
  assert.ok(r100.stats.evaluated <= 100);
  assert.equal(r100.stats.evaluated, r100.trials.length);
  assert.equal(r100.stats.truncated, 0);

  // 5) Fair round-robin across two eligible natural seeds converging on the same union, with tight budget 2.
  const closureBr = resolveJointClosure(model, 'branch:root1');
  assert.equal(closureBr.ok, true);
  assert.equal(closureBr.expanded, true);
  assert.deepEqual(closureBr.addedMemberIds, ['root2']);
  const twoReqs = [
    { groupId: 'module:bridgeA', memberIds: closure.memberIds },
    { groupId: 'branch:root1', memberIds: closureBr.memberIds },
  ];
  const rFair = trialJointCorrections(model, catalog, twoReqs, { maxTrials: 2, observations: obs });
  assert.equal(rFair.ok, true);
  assert.equal(rFair.stats.evaluated, 2);
  assert.equal(rFair.trials.length, 2);
  assert.deepEqual(rFair.trials.map((t) => t.groupId), ['module:bridgeA', 'branch:root1']);
  assert.equal(rFair.stats.byStatus.feasible, 2);

  // 6) Deterministic repeated calls & zero input mutation (frozen inputs).
  const freeze = (v) => {
    if (v && typeof v === 'object' && !Object.isFrozen(v)) {
      Object.freeze(v);
      for (const child of Object.values(v)) freeze(child);
    }
    return v;
  };
  const frozenModel = freeze(buildBroadBridge(catalog));
  const frozenCatalog = freeze(clone(catalog));
  const frozenReqs = freeze([{ groupId: 'module:bridgeA', memberIds: closure.memberIds, seedMemberIds: closure.seedMemberIds }]);
  const frozenObs = freeze({ lockedFacts: [] });
  const runA = trialJointCorrections(frozenModel, frozenCatalog, frozenReqs, { maxTrials: 8, observations: frozenObs });
  const runB = trialJointCorrections(frozenModel, frozenCatalog, frozenReqs, { maxTrials: 8, observations: frozenObs });
  assert.deepEqual(runA, runB, 'repeated calls must be byte-identical');
  assert.equal(runA.ok, true);
  assert.equal(runA.stats.changedModelParts, 0);
  assert.equal('model' in runA || 'patched' in runA, false);
  assert.equal(JSON.stringify({ model, catalog, reqs, obs }), snapshot, 'inputs must never be mutated');
});

test('J10. nested child module closure (downward-only) is accepted without false split rejection and covers only B expansion', () => {
  const model = buildBroadBridge(catalog, {
    mutate(m) {
      m.modules = [
        { id: 'bridgeA', parts: ['root1'] },
        { id: 'boom', parent: 'bridgeA', parts: ['root2', 'span'] },
        { id: 'podB', parts: ['b1', 'b2'] },
      ];
      for (const p of m.parts) {
        if (p.id === 'root1') p.module = 'bridgeA';
        else if (p.id === 'root2' || p.id === 'span') p.module = 'boom';
        else if (p.id === 'b1' || p.id === 'b2') p.module = 'podB';
      }
    },
  });
  strictBaseline(model, 'nested module');
  const closure = resolveJointClosure(model, 'module:boom');
  assert.equal(closure.ok, true);
  assert.deepEqual(closure.seedMemberIds, ['root2', 'span']);
  assert.deepEqual(closure.addedMemberIds, ['b1', 'b2']);
  assert.deepEqual(closure.memberIds, ['b1', 'b2', 'root2', 'span']);
  assert.deepEqual(closure.componentIds, ['module:boom', 'module:podB']);
  assert.ok(!closure.memberIds.includes('root1'), 'downward-only closure must not pull parent direct member root1');
  assert.equal(closure.expanded, true);

  const requests = [{ groupId: 'module:boom', memberIds: closure.memberIds, seedMemberIds: closure.seedMemberIds }];
  const r = trialJointCorrections(model, catalog, requests, { maxTrials: 12 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
  assert.equal(r.stats.eligibleGroups, 1);
  assert.ok(!r.exclusions.some((e) => e.code === 'split-declared-module'), 'authentic B closure must not be rejected as split');
  assert.ok(r.stats.evaluated > 0);
  const feasible = r.trials.filter((t) => t.status === 'feasible');
  assert.ok(feasible.length > 0);
  for (const t of feasible) {
    replayJointAndVerify(model, t, closure.memberIds);
    assertBoundaryPairsShape(t, model);
  }
});

test('J11. malformed inputs and option envelopes fail closed without trials', () => {
  const model = buildBroadBridge(catalog);
  const closure = resolveJointClosure(model, 'module:bridgeA');
  const reqs = [{ groupId: 'module:bridgeA', memberIds: closure.memberIds }];

  assert.equal(trialJointCorrections(null, catalog, reqs).ok, false);
  assert.equal(trialJointCorrections(model, null, reqs).ok, false);
  assert.equal(trialJointCorrections(model, catalog, 'bad').ok, false);
  assert.equal(trialJointCorrections(model, catalog, reqs, null).ok, false);
  assert.equal(trialJointCorrections(model, catalog, reqs, { observations: 'bad' }).ok, false);
  const rBad = trialJointCorrections(model, catalog, [null, 5, { groupId: 'module:bridgeA' }], { maxTrials: 4 });
  assert.equal(rBad.trials.length, 0);
  assert.equal(rBad.stats.evaluated, 0);
  assert.ok(rBad.errors.length > 0);
});
