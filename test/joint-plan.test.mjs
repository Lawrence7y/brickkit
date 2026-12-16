/**
 * Phase 38 C regression tests: planJointCorrections（跨组件依赖闭包联合纠错规划）。
 *
 * 自包含合成夹具（真实目录件号 + 真实凸点/底孔几何 + 声明的模块/机构/子组件/挂接），
 * 不读取 out/、照片或其他私有数据；不修改任何实现、既有测试或夹具。
 * B（joint-closure.js）为真实依赖；本文件只用真实 resolveJointClosure 的闭包结果校验 C。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { planJointCorrections, JOINT_PLAN_THRESHOLDS } from '../src/core/repair/joint-plan.js';
import { planGroupCorrections, rankGroupCorrections } from '../src/core/repair/group-plan.js';
import { resolveJointClosure } from '../src/core/repair/joint-closure.js';

// ───────────────────────────── 基础工具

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
  assert.ok(!ArrayBuffer.isView(value), `${label} 不得暴露二进制缓冲`);
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonSafe(item, `${label}[${index}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) assertJsonSafe(child, `${label}.${key}`);
    return;
  }
  assert.ok(value === null || ['string', 'number', 'boolean'].includes(typeof value), `${label} 必须是 JSON 标量`);
}

function assertDeterministicJson(value) {
  assertJsonSafe(value);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value);
}

// ───────────────────────────── 目录与模型夹具（真实件号）

/**
 * 合成精简目录：只用真实件号与合理尺寸/高度，足以让 partConnectors / lockingClutchStats 判定真实扣合。
 * 3007 = 2×8 砖；3001 = 2×4 砖；3005 = 1×1 砖；2456 = 2×6 砖。
 */
const CATALOG = deepFreeze(clone({
  parts: {
    3007: { partId: '3007', size: [2, 8], h: 3, kind: 'brick' },
    3001: { partId: '3001', size: [2, 4], h: 3, kind: 'brick' },
    3005: { partId: '3005', size: [1, 1], h: 3, kind: 'brick' },
    2456: { partId: '2456', size: [2, 6], h: 3, kind: 'brick' },
  },
}));

function p(id, part, at, extra = {}) {
  return { id, part, color: 4, at, rot: 0, up: '+y', step: 1, status: 'inferred', ...extra };
}

function modelOf(parts, extra = {}) {
  return { format: 'brickbuild', version: '0.2', parts, ...extra };
}

/**
 * 两个独立根（a1/a2 都直接落在固定底座上，互不在同一 snap 祖先链）由外部桥接件 bridge 物理跨接；
 * 第二模块 arm（b1/b2）挂在 bridge 上并随其移动。没有任何完整 Phase 37 snap 分支能表示这个联合刚体。
 */
function wingFixture() {
  return modelOf([
    p('base', '3007', [0, 0, 0]),
    p('a1', '3005', [0, 3, 0], { snap: { on: 'base' }, module: 'wing' }),
    p('a2', '3005', [0, 3, 4], { snap: { on: 'base' }, module: 'wing' }),
    p('bridge', '2456', [0, 6, 0], { snap: { on: 'a1' }, module: 'bridge-mod' }),
    p('b1', '3005', [0, 9, 0], { snap: { on: 'bridge' }, module: 'arm' }),
    p('b2', '3005', [0, 12, 0], { snap: { on: 'b1' }, module: 'arm' }),
  ], {
    modules: [
      { id: 'wing', parts: ['a1', 'a2'] },
      { id: 'bridge-mod', parts: ['bridge'] },
      { id: 'arm', parts: ['b1', 'b2'] },
    ],
  });
}

/** 普通塔身模块 module:tower={t1,t2}；t3 是挂在 t2 上、未声明的出向 snap 子件。 */
function towerFixture(extra = {}) {
  return modelOf([
    p('base', '3007', [0, 0, 0]),
    p('t1', '3001', [0, 3, 0], { snap: { on: 'base' }, module: 'tower' }),
    p('t2', '3001', [0, 6, 0], { snap: { on: 't1' }, module: 'tower' }),
    p('t3', '3005', [0, 9, 0], { snap: { on: 't2' } }),
  ], { modules: [{ id: 'tower', parts: ['t1', 't2'] }], ...extra });
}

/**
 * 别名夹具：module:tower={t1,t2} 与 snap 分支 branch:t1={t1,t2} 等成员（自然别名）；
 * 另一声明模块 S={s0,t2} 与 tower 相交，闭包把两者补全成同一联合 {s0,t1,t2}。
 */
function aliasFixture(extra = {}) {
  return modelOf([
    p('base', '3007', [0, 0, 0]),
    p('t1', '3005', [0, 3, 0], { snap: { on: 'base' }, module: 'tower' }),
    p('s0', '3005', [0, 3, 4], { snap: { on: 'base' }, module: 'S' }),
    p('t2', '2456', [0, 6, 0], { snap: { on: 't1' }, module: 'tower' }),
  ], {
    modules: [{ id: 'tower', parts: ['t1', 't2'] }, { id: 'S', parts: ['s0', 't2'] }],
    ...extra,
  });
}

/** 5 件 1×1 叠链：声明模块 X={x1,x2}, Y={x3,y1}, Z={y1,z1}（Y/Z 相交于 y1）→ 两个重叠联合。 */
function chainFixture() {
  return modelOf([
    p('base', '3007', [0, 0, 0]),
    p('x1', '3005', [0, 3, 0], { snap: { on: 'base' }, module: 'X' }),
    p('x2', '3005', [0, 6, 0], { snap: { on: 'x1' }, module: 'X' }),
    p('x3', '3005', [0, 9, 0], { snap: { on: 'x2' }, module: 'Y' }),
    p('y1', '3005', [0, 12, 0], { snap: { on: 'x3' }, module: 'Y' }),
    p('z1', '3005', [0, 15, 0], { snap: { on: 'y1' }, module: 'Z' }),
  ], {
    modules: [
      { id: 'X', parts: ['x1', 'x2'] },
      { id: 'Y', parts: ['x3', 'y1'] },
      { id: 'Z', parts: ['y1', 'z1'] },
    ],
  });
}

/**
 * 嵌套模块：module:parent 解析成员 {p0,c1,c2}；module:child(parent=parent) 成员 {c1,c2}。
 * module:child 的闭包只含 {c1,c2}——它是 parent 的真子集（缺少子成员），必须拒绝。
 */
function nestedFixture() {
  return modelOf([
    p('base', '3007', [0, 0, 0]),
    p('p0', '3005', [0, 3, 0], { snap: { on: 'base' } }),
    p('c1', '3005', [0, 3, 4], { snap: { on: 'base' }, module: 'child' }),
    p('c2', '3005', [0, 6, 4], { snap: { on: 'c1' }, module: 'child' }),
  ], {
    modules: [
      { id: 'parent', parts: ['p0'] },
      { id: 'child', parent: 'parent', parts: ['c1', 'c2'] },
    ],
  });
}

/**
 * 单一模块内的扩展：module:box={u1,u2,u3}，branch:u1={u1,u3}（u2 不在 u1 的 snap 后代中）。
 * branch:u1 的闭包补全为 {u1,u2,u3} = 整个 box → 只是“单模块内补全”，无跨组件依赖。
 */
function singleUnitFixture() {
  return modelOf([
    p('base', '3007', [0, 0, 0]),
    p('u1', '3005', [0, 3, 0], { snap: { on: 'base' }, module: 'box' }),
    p('u2', '3005', [0, 3, 4], { snap: { on: 'base' }, module: 'box' }),
    p('u3', '2456', [0, 6, 0], { snap: { on: 'u1' }, module: 'box' }),
  ], { modules: [{ id: 'box', parts: ['u1', 'u2', 'u3'] }] });
}

/** 声明模块包含模型中不存在的成员：Phase 37 记 membership-invalid；B 报拓扑阻断 unknown-member-reference。 */
function ghostFixture() {
  return modelOf([
    p('base', '3007', [0, 0, 0]),
    p('g1', '3005', [0, 3, 0], { snap: { on: 'base' }, module: 'ghost' }),
    p('g2', '3005', [0, 6, 0], { snap: { on: 'g1' }, module: 'ghost' }),
  ], { modules: [{ id: 'ghost', parts: ['g1', 'g2', 'missing-part'] }] });
}

// ───────────────────────────── 已登记上下文（frame + registration）桩

function makeScene({ photoId, w = 32, h = 24, az = 0, el = 0 }) {
  const mask = new Uint8Array(w * h);
  const owners = new Int32Array(w * h).fill(-1);
  const ids = [];
  const indexByPart = new Map();
  const sha256 = shaOf(photoId);
  const frame = { photoId, sha256, kind: 'exterior', w, h, mask, az, el, roll: 0 };
  const registration = {
    photoId, sha256, kind: 'exterior', w, h, status: 'registered',
    pose: { az, el, roll: 0 }, owners, ids,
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
    /** 有 owner 的矩形；fg=false 表示 owner 像素落在照片前景掩膜之外（excess）。 */
    paint(partId, x0, y0, x1, y1, { fg = true } = {}) {
      const index = ownerIndex(partId);
      rect(x0, y0, x1, y1, (i) => {
        owners[i] = index;
        mask[i] = fg ? 1 : 0;
      });
    },
    /** 仅前景掩膜、无 owner（-1）→ 邻近缺失证据。 */
    paintMaskOnly(x0, y0, x1, y1) {
      rect(x0, y0, x1, y1, (i) => {
        mask[i] = 1;
      });
    },
    context() {
      return { frame, registration };
    },
  };
}

/** 两个已登记独立方向视角；paintFn 对每个场景作相同绘制。 */
function twoViews(paintFn) {
  const make = (photoId, az, el) => {
    const scene = makeScene({ photoId, az, el });
    paintFn(scene);
    return scene.context();
  };
  return [make('ph-front', 0, 0), make('ph-back', 180, 5)];
}

function snapshotScenes(contexts) {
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

// 场景画法（owner 像素 ≥ 4，excess/missing 像素 ≥ 4 且占比 ≥ 0.001）

function wingExcessContexts() {
  return twoViews((s) => {
    s.paint('base', 2, 14, 22, 20);
    s.paint('a1', 4, 8, 9, 12);
    s.paint('a2', 9, 8, 14, 12);
    s.paint('bridge', 4, 4, 14, 8, { fg: false });
    s.paint('b1', 14, 8, 19, 12, { fg: false });
    s.paint('b2', 19, 8, 24, 12, { fg: false });
  });
}

/** 只有新增成员 t3 有 excess（种子 t1/t2 自身轮廓无残差）。 */
function towerAddedExcessContexts() {
  return twoViews((s) => {
    s.paint('base', 2, 14, 22, 20);
    s.paint('t1', 4, 10, 16, 14);
    s.paint('t2', 4, 6, 16, 10);
    s.paint('t3', 4, 0, 16, 6, { fg: false });
  });
}

/** 全部成员都在前景内：健康轮廓，无 excess / missing。 */
function towerHealthyContexts() {
  return twoViews((s) => {
    s.paint('base', 2, 14, 22, 20);
    s.paint('t1', 4, 10, 16, 14);
    s.paint('t2', 4, 6, 16, 10);
    s.paint('t3', 4, 0, 16, 6);
  });
}

/** 只有成员之外（union 不可能覆盖）的 owner：联合缺可见支撑。 */
function towerUnobservedContexts() {
  return twoViews((s) => {
    s.paint('base', 2, 14, 22, 20);
  });
}

/** 健康 owner + 紧邻 t2/t3、仅属联合的 mask-only 前景：联合整体邻近缺失。 */
function towerMissingContexts() {
  return twoViews((s) => {
    s.paint('t3', 10, 0, 16, 4);
    s.paint('t2', 10, 4, 16, 8);
    s.paint('t1', 10, 8, 16, 12);
    s.paint('base', 2, 12, 24, 18);
    s.paintMaskOnly(7, 0, 10, 4);
  });
}

function aliasExcessContexts() {
  return twoViews((s) => {
    s.paint('base', 2, 14, 22, 20);
    s.paint('t1', 4, 10, 10, 14);
    s.paint('t2', 4, 6, 10, 10);
    s.paint('s0', 10, 10, 14, 14, { fg: false });
  });
}

function chainExcessContexts() {
  return twoViews((s) => {
    s.paint('base', 2, 10, 28, 20);
    s.paint('x1', 2, 0, 6, 4, { fg: false });
    s.paint('x2', 6, 0, 10, 4, { fg: false });
    s.paint('x3', 10, 0, 14, 4, { fg: false });
    s.paint('y1', 14, 0, 18, 4, { fg: false });
    s.paint('z1', 18, 0, 22, 4, { fg: false });
  });
}

function singleUnitExcessContexts() {
  return twoViews((s) => {
    s.paint('base', 2, 14, 22, 20);
    s.paint('u1', 4, 10, 10, 14);
    s.paint('u2', 10, 10, 16, 14);
    s.paint('u3', 4, 4, 16, 10, { fg: false });
  });
}

function nestedExcessContexts() {
  return twoViews((s) => {
    s.paint('base', 2, 14, 22, 20);
    s.paint('p0', 4, 10, 10, 14);
    s.paint('c1', 10, 10, 16, 14);
    s.paint('c2', 10, 4, 16, 10, { fg: false });
  });
}

// ───────────────────────────── Phase 34/35 形状的 review / locations 桩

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

// ───────────────────────────── 联合计划不变量（对齐 Phase 38 D 的跨引用校验口径）

const GROUP_SOURCES = ['module', 'subassembly', 'branch'];

function assertIssueShape(issue, label) {
  assert.ok(issue && typeof issue === 'object', `${label} 必须是对象`);
  assert.equal(typeof issue.code, 'string', `${label}.code`);
  assert.ok(issue.code.length > 0);
  assert.equal(typeof issue.msg, 'string', `${label}.msg`);
  assert.ok(issue.msg.length > 0);
  for (const key of ['groupId', 'partId', 'mechanismId', 'trialId', 'photoId']) {
    if (key in issue) {
      assert.equal(typeof issue[key], 'string', `${label}.${key}`);
      assert.ok(issue[key].length > 0);
    }
  }
}

function assertSortedUnique(list, label) {
  assert.ok(Array.isArray(list), `${label} 必须是数组`);
  for (const item of list) assert.equal(typeof item, 'string', `${label} 成员必须是字符串`);
  assert.deepEqual(list, [...new Set(list)].sort(), `${label} 必须唯一且按字典序排序`);
}

function assertJointInvariants(plan, model, phase37) {
  assert.equal(plan.identityAccepted, false);
  assert.ok(Array.isArray(plan.errors) && Array.isArray(plan.warnings));
  for (const issue of [...plan.errors, ...plan.warnings]) assertIssueShape(issue, 'issue');
  assert.ok(Array.isArray(plan.groups) && Array.isArray(plan.requests) && Array.isArray(plan.seeds));
  const modelIds = new Set(model.parts.map((part) => part.id));
  const seedIds = new Set(plan.seeds.map((seed) => seed.groupId));
  const groupIds = new Set(plan.groups.map((group) => group.groupId));
  assert.equal(groupIds.size, plan.groups.length, '联合组编号必须唯一');
  assertSortedUnique(plan.groups.map((group) => group.groupId), 'groups.groupId');

  for (const group of plan.groups) {
    const at = `group ${group.groupId}`;
    assert.equal(group.identityAccepted, false, at);
    assert.ok(GROUP_SOURCES.includes(group.source), `${at} source`);
    assert.ok(group.groupId.startsWith(`${group.source}:`), `${at} 前缀必须匹配 source`);
    assert.ok(Array.isArray(group.memberIds) && group.memberIds.length >= 2, at);
    assertSortedUnique(group.memberIds, `${at}.memberIds`);
    for (const id of group.memberIds) assert.ok(modelIds.has(id), `${at} 成员 ${id} 不在模型中`);
    assertSortedUnique(group.seedMemberIds, `${at}.seedMemberIds`);
    assert.ok(group.seedMemberIds.length >= 1, at);
    for (const id of group.seedMemberIds) assert.ok(group.memberIds.includes(id), `${at} seedMemberIds ⊆ memberIds`);
    assert.ok(Array.isArray(group.seedGroupIds) && group.seedGroupIds.length >= 1, at);
    assertSortedUnique(group.seedGroupIds, `${at}.seedGroupIds`);
    assert.ok(group.seedGroupIds.includes(group.groupId), `${at} seedGroupIds 必须包含规范编号`);
    for (const id of group.seedGroupIds) {
      assert.ok(seedIds.has(id) || groupIds.has(id), `${at} seedGroupIds 引用了未知种子 ${id}`);
    }
    assert.ok(Array.isArray(group.componentIds), at);
    for (const id of group.componentIds) assert.equal(typeof id, 'string', `${at}.componentIds`);
    assertSortedUnique(group.addedMemberIds, `${at}.addedMemberIds`);
    for (const id of group.addedMemberIds) assert.ok(group.memberIds.includes(id), at);
    const unionIds = [...new Set([...group.seedMemberIds, ...group.addedMemberIds])].sort();
    assert.deepEqual(unionIds, group.memberIds, `${at} memberIds 必须是 seedMemberIds ∪ addedMemberIds 的完整并集`);
    assert.deepEqual(group.addedMemberIds, group.memberIds.filter((id) => !group.seedMemberIds.includes(id)), at);
    assert.ok(Array.isArray(group.steps), at);
    assert.equal(group.steps.length, group.addedMemberIds.length, `${at} 每个新增成员恰好一条步骤`);
    const stepped = new Set();
    for (const step of group.steps) {
      assert.equal(typeof step.kind, 'string', at);
      assert.ok(step.kind.length > 0, at);
      assert.equal(typeof step.partId, 'string', at);
      assert.ok(group.addedMemberIds.includes(step.partId), `${at} 步骤必须指向新增成员`);
      assert.ok(!stepped.has(step.partId), `${at} 步骤 partId 重复`);
      stepped.add(step.partId);
      if (step.fromId !== undefined) assert.equal(typeof step.fromId, 'string', at);
      if (step.componentId !== undefined) assert.equal(typeof step.componentId, 'string', at);
    }
    assert.deepEqual([...stepped].sort(), group.addedMemberIds, `${at} 步骤必须覆盖全部新增成员`);
    assert.ok(Array.isArray(group.blockers), at);
    for (const blocker of group.blockers) assertIssueShape(blocker, `${at}.blocker`);
    assert.equal(typeof group.locked, 'boolean', at);
    assert.equal(typeof group.selected, 'boolean', at);
    assert.ok(Array.isArray(group.reasons) && group.reasons.every((line) => typeof line === 'string' && line.length > 0), at);
    assert.ok(Array.isArray(group.aliases), at);
    assert.equal(typeof group.guidance, 'string', at);
    assert.ok(group.residual === null || group.residual === undefined || typeof group.residual === 'object', at);
    assert.ok(group.excluded === null || (group.excluded && typeof group.excluded.code === 'string' && typeof group.excluded.msg === 'string'), at);
    if (group.selected) {
      assert.equal(group.locked, false, `${at} 已选组不得锁定`);
      assert.equal(group.excluded, null, `${at} 已选组不得带 excluded`);
      assert.equal(group.blockers.length, 0, `${at} 已选组不得有阻断`);
    } else {
      assert.ok(group.excluded && group.excluded.code, `${at} 未选组必须给出排除代码`);
    }
    if (group.locked) assert.equal(group.selected, false, `${at} 锁定组不得 selected`);
  }

  const selectedIds = plan.groups.filter((group) => group.selected).map((group) => group.groupId);
  assert.deepEqual(plan.requests.map((row) => row.groupId).sort(), selectedIds.sort(), 'requests 必须一一对应已选组');
  for (const request of plan.requests) {
    const group = plan.groups.find((row) => row.groupId === request.groupId);
    assert.ok(group);
    assert.deepEqual(request, group, 'requests 行必须是同一完整 Group 行');
    assert.ok(request.constraints && typeof request.constraints === 'object');
    assert.ok(request.residual && typeof request.residual === 'object');
  }
  const requestIds = new Set(plan.requests.map((row) => row.groupId));
  for (const request of plan.requests) assert.ok(request.selected === true && request.locked === false, 'request 必须已选未锁');
  for (const group of plan.groups) {
    if (group.selected) assert.ok(requestIds.has(group.groupId));
  }

  // seeds：全部 Phase 37 自然种子都在，基线代码与闭包引用可核对
  assert.equal(plan.seeds.length, phase37.groups.length, '全部 Phase 37 自然种子都必须报告');
  assertSortedUnique(plan.seeds.map((seed) => seed.groupId), 'seeds.groupId');
  for (const p37 of phase37.groups) assert.ok(plan.seeds.some((seed) => seed.groupId === p37.groupId));
  for (const seed of plan.seeds) {
    const at = `seed ${seed.groupId}`;
    assert.ok(GROUP_SOURCES.includes(seed.source), at);
    assert.ok(seed.groupId.startsWith(`${seed.source}:`), at);
    assert.ok(Array.isArray(seed.memberIds) && seed.memberIds.length >= 1, at);
    assertSortedUnique(seed.memberIds, `${at}.memberIds`);
    for (const id of seed.memberIds) assert.ok(modelIds.has(id), at);
    assert.ok(Array.isArray(seed.aliases), at);
    assert.ok(seed.baselineCode === null || typeof seed.baselineCode === 'string', at);
    assert.ok(seed.closureGroupId === null || typeof seed.closureGroupId === 'string', at);
    assert.equal(typeof seed.expanded, 'boolean', at);
    assert.ok(Array.isArray(seed.addedMemberIds), at);
    assertSortedUnique(seed.addedMemberIds, `${at}.addedMemberIds`);
    for (const id of seed.addedMemberIds) assert.ok(modelIds.has(id), at);
    if (seed.expanded) assert.ok(seed.addedMemberIds.length > 0, `${at} 声明扩展却没有新增成员`);
    else assert.equal(seed.addedMemberIds.length, 0, `${at} 未扩展却有新增成员`);
    assert.ok(Array.isArray(seed.blockers), at);
    for (const blocker of seed.blockers) assertIssueShape(blocker, `${at}.blocker`);
    if (seed.closureGroupId !== null) {
      assert.ok(groupIds.has(seed.closureGroupId), `${at} closureGroupId 必须指向真实联合组`);
      const group = plan.groups.find((row) => row.groupId === seed.closureGroupId);
      assert.ok(group.seedGroupIds.includes(seed.groupId), `${at} 联合组 seedGroupIds 必须回指该种子`);
      for (const id of seed.memberIds) assert.ok(group.memberIds.includes(id), `${at} 种子成员必须 ⊆ 联合成员`);
      for (const id of seed.addedMemberIds) assert.ok(group.memberIds.includes(id), `${at} 新增成员必须 ⊆ 联合成员`);
    } else {
      assert.equal(seed.expanded, false, `${at} 无闭包引用时不得声明扩展`);
    }
  }
  const p37BySeed = new Map(phase37.groups.map((group) => [group.groupId, group]));
  for (const seed of plan.seeds) {
    assert.equal(seed.baselineCode, p37BySeed.get(seed.groupId).excluded?.code ?? null, `seed ${seed.groupId} baselineCode 必须等于 Phase 37 原始排除原因`);
  }

  // 统计字段（D 依赖）
  assert.equal(plan.stats.seeds.reported, plan.seeds.length);
  assert.equal(plan.stats.seeds.expanded, plan.seeds.filter((seed) => seed.expanded).length);
  assert.equal(plan.stats.groups.uniqueUnions, plan.groups.length);
  assert.equal(plan.stats.groups.emitted, plan.groups.length);
  assert.equal(plan.stats.groups.selected, plan.groups.filter((group) => group.selected).length);
  assert.equal(plan.stats.groups.requested, plan.requests.length);
  const baselineCounts = {};
  for (const seed of plan.seeds) {
    const key = seed.baselineCode === null ? 'null' : seed.baselineCode;
    baselineCounts[key] = (baselineCounts[key] || 0) + 1;
  }
  assert.deepEqual(plan.stats.seeds.byBaselineCode, baselineCounts);
  assertDeterministicJson(plan);
}

// ───────────────────────────── 排名阶段桩（Phase 37 A/B 形状）

function trialChangesFor(model, memberIds) {
  return memberIds.map((partId) => {
    const part = model.parts.find((row) => row.id === partId);
    assert.ok(part, `trial member ${partId} must exist`);
    const before = { part: part.part, at: part.at.slice(), rot: 0, up: '+y' };
    const after = { part: part.part, at: [part.at[0] + 1, part.at[1], part.at[2]], rot: 0, up: '+y' };
    return { partId, before, after };
  });
}

function feasibleTrial(trialId, request, model, anchorParentId, overrides = {}) {
  const anchorPart = overrides.anchorPart ?? request.memberIds.find((id) => model.parts.find((part) => part.id === id)?.snap?.on === anchorParentId) ?? request.memberIds[0];
  return {
    trialId,
    groupId: request.groupId,
    memberIds: request.memberIds.slice(),
    kind: overrides.kind ?? 'move',
    changes: overrides.changes ?? trialChangesFor(model, request.memberIds),
    anchor: { parentId: anchorParentId, partId: anchorPart, stud: 0, receptor: 0 },
    rotation: overrides.rotation ?? 0,
    status: overrides.status ?? 'feasible',
    reasons: overrides.reasons ?? [],
    identityAccepted: false,
  };
}

function compView(photoId, verdict, independenceGroup, overrides = {}) {
  const gained = overrides.gainedPixels ?? (verdict === 'support' ? 6 : 0);
  const lost = overrides.lostPixels ?? (verdict === 'regression' ? 5 : 0);
  return {
    photoId,
    sha256: overrides.sha256 ?? shaOf(photoId),
    beforeError: overrides.beforeError ?? 20,
    afterError: (overrides.beforeError ?? 20) - gained + lost,
    gainedPixels: gained,
    lostPixels: lost,
    verdict,
    ...(independenceGroup !== undefined ? { independenceGroup } : {}),
    ...(overrides.az !== undefined ? { pose: { az: overrides.az, el: overrides.el ?? 0, roll: 0 } } : {}),
  };
}

function groupComp(trialId, groupId, verdict, views, overrides = {}) {
  let supportViews = 0;
  let regressViews = 0;
  const groups = new Map();
  for (const view of views) {
    if (view.independenceGroup === undefined || view.independenceGroup === null) continue;
    if (!groups.has(view.independenceGroup)) groups.set(view.independenceGroup, []);
    groups.get(view.independenceGroup).push(view);
  }
  for (const members of groups.values()) {
    if (members.some((member) => member.verdict === 'regression')) regressViews += 1;
    else if (members.some((member) => member.verdict === 'support')) supportViews += 1;
  }
  const netPixels = views.reduce((sum, view) => sum + view.gainedPixels - view.lostPixels, 0);
  return {
    trialId,
    groupId,
    verdict,
    supportViews: overrides.supportViews ?? supportViews,
    regressViews: overrides.regressViews ?? regressViews,
    netPixels: overrides.netPixels ?? netPixels,
    reasons: overrides.reasons ?? [],
    views,
    identityAccepted: false,
  };
}

function improvedViews(prefix = 'ph') {
  return [
    compView(`${prefix}-front`, 'support', 0, { az: 0, gainedPixels: 8 }),
    compView(`${prefix}-back`, 'support', 1, { az: 180, gainedPixels: 6 }),
  ];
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

function visualOf(comparisons) {
  return { ok: true, errors: [], warnings: [], comparisons };
}

// ═════════════════════════════════════════════════════════════════════════
// T01 真实联合：独立根 + 外部桥接 + 挂接模块（自动/显式、Phase37-vs-38、确定性只读）
// ═════════════════════════════════════════════════════════════════════════

test('T01 wing：两个独立根由外部桥接件耦合、第二模块挂接其上；自动与显式联合请求且只读确定', () => {
  const model = wingFixture();
  const contexts = wingExcessContexts();
  const snapshot = snapshotScenes(contexts);

  // Phase 37 无法把该模块当作单组刚体（两个独立根未内部刚接、分支与声明模块部分重叠）。
  const phase37 = planGroupCorrections(model, CATALOG, { contexts });
  const wing37 = phase37.groups.find((group) => group.groupId === 'module:wing');
  assert.ok(wing37, 'Phase 37 必须发现 module:wing');
  assert.ok(wing37.excluded, 'Phase 37 对两个独立根的模块必须给出排除原因');
  assert.equal(wing37.excluded.code, 'nonrigid');
  assert.ok(phase37.requests.every((row) => row.groupId !== 'module:wing'), 'Phase 37 不得请求 module:wing');

  // B 闭包：两个根 + 外部桥 + 挂在桥上的第二模块组成唯一刚体联合。
  const closure = resolveJointClosure(model, 'module:wing');
  assert.equal(closure.ok, true);
  assert.deepEqual(closure.seedMemberIds, ['a1', 'a2']);
  assert.deepEqual(closure.memberIds, ['a1', 'a2', 'b1', 'b2', 'bridge']);
  assert.deepEqual(closure.addedMemberIds, ['b1', 'b2', 'bridge']);
  assert.equal(closure.expanded, true);

  const frozenModel = deepFreeze(clone(model));
  const plan = planJointCorrections(frozenModel, CATALOG, { contexts });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.errors, []);
  assertScenesUnchanged(contexts, snapshot);
  assertJointInvariants(plan, model, phase37);

  assert.deepEqual(plan.groups.map((group) => group.groupId), ['branch:base', 'branch:bridge', 'module:arm', 'module:wing']);
  assert.deepEqual(plan.requests.map((group) => group.groupId), ['module:wing']);
  const req = plan.requests[0];
  assert.equal(req.selected, true);
  assert.equal(req.locked, false);
  assert.equal(req.excluded, null);
  assert.equal(req.selectionType, 'silhouette');
  assert.deepEqual(req.memberIds, ['a1', 'a2', 'b1', 'b2', 'bridge']);
  assert.deepEqual(req.seedMemberIds, ['a1', 'a2']);
  assert.deepEqual(req.addedMemberIds, ['b1', 'b2', 'bridge']);
  assert.deepEqual(req.seedGroupIds, ['branch:a1', 'module:wing']);
  assert.deepEqual(req.aliases, []);
  assert.deepEqual(req.componentIds, ['module:arm', 'module:bridge-mod', 'module:wing']);
  assert.equal(req.steps.length, 3);
  assert.deepEqual(req.steps.map((step) => step.partId).sort(), ['b1', 'b2', 'bridge']);
  assert.ok(req.steps.some((step) => step.kind === 'snap-child' && step.partId === 'bridge' && step.fromId === 'a1'), '桥接件必须由 a1 的出向 snap 子件追溯');
  assert.equal(req.blockers.length, 0);
  assert.equal(req.constraints.rigidConnected, true);
  assert.equal(req.constraints.componentCount, 3);
  assert.ok(req.constraints.externalRigidPairs >= 2, '两个独立根都必须对外部基座有刚性接口');
  assert.equal(req.constraints.crossComponentRigidEdges, 3);
  assert.ok(req.residual.ownerPixels > 0);
  assert.ok(req.residual.excessViewCount > 0);
  assert.equal(req.residual.missingViewCount, 0);
  assert.equal(req.provenance.kind, 'joint');
  assert.equal(req.provenance.representativeGroupId, 'module:wing');
  assert.deepEqual(req.provenance.expandedSeeds, ['branch:a1', 'module:wing']);
  assert.ok(req.reasons.some((line) => line.includes('跨组件结构')));
  assert.ok(req.guidance.length > 0);

  // seeds：全部 Phase 37 自然种子都有行；可证明完整的闭包清除 external-dependent/declared-partial/nonrigid 等基线原因
  const seedMap = new Map(plan.seeds.map((seed) => [seed.groupId, seed]));
  assert.deepEqual(plan.seeds.map((seed) => seed.groupId), phase37.groups.map((group) => group.groupId));
  const wingSeed = seedMap.get('module:wing');
  assert.equal(wingSeed.baselineCode, 'nonrigid');
  assert.equal(wingSeed.closureGroupId, 'module:wing');
  assert.equal(wingSeed.expanded, true);
  assert.deepEqual(wingSeed.addedMemberIds, ['b1', 'b2', 'bridge']);
  assert.deepEqual(wingSeed.blockers, []);
  const aliasSeed = seedMap.get('branch:a1');
  assert.equal(aliasSeed.baselineCode, 'declared-partial');
  assert.equal(aliasSeed.closureGroupId, 'module:wing');
  assert.equal(aliasSeed.expanded, true);
  assert.deepEqual(aliasSeed.addedMemberIds, ['a2']);
  assert.deepEqual(aliasSeed.blockers, []);
  assert.equal(seedMap.get('module:arm').closureGroupId, 'module:arm');
  assert.equal(seedMap.get('module:arm').expanded, false);
  assert.deepEqual(seedMap.get('module:arm').blockers.map((issue) => issue.code), ['unchanged']);
  assert.equal(seedMap.get('branch:base').baselineCode, 'model-sized');
  assert.deepEqual(seedMap.get('branch:base').blockers.map((issue) => issue.code), ['model-sized']);

  // 未扩展/整模型联合行仅作诊断保留，不进入 requests
  const armRow = plan.groups.find((group) => group.groupId === 'module:arm');
  assert.equal(armRow.selected, false);
  assert.equal(armRow.excluded.code, 'unchanged');
  assert.deepEqual(armRow.addedMemberIds, []);
  assert.deepEqual(armRow.steps, []);
  assert.equal(plan.groups.find((group) => group.groupId === 'branch:base').excluded.code, 'model-sized');

  // 确定性：重复运行结果逐字段一致（输入已 deepFreeze，无法被改写）
  const again = planJointCorrections(frozenModel, CATALOG, { contexts });
  assert.deepEqual(again, plan);

  // 显式选定：只报告该联合、使用实际请求编号；Phase 37 可见即可请求（explicit）
  const phase37Explicit = planGroupCorrections(model, CATALOG, { contexts, groupId: 'module:wing' });
  const explicit = planJointCorrections(frozenModel, CATALOG, { contexts, groupId: 'module:wing' });
  assert.equal(explicit.ok, true, JSON.stringify(explicit.errors));
  assertJointInvariants(explicit, model, phase37Explicit);
  assert.equal(explicit.groups.length, 1);
  assert.equal(explicit.groups[0].groupId, 'module:wing');
  assert.equal(explicit.groups[0].selected, true);
  assert.equal(explicit.groups[0].selectionType, 'explicit');
  assert.deepEqual(explicit.seeds.map((seed) => seed.groupId), ['module:wing']);
  assert.equal(explicit.seeds[0].closureGroupId, 'module:wing');
  assert.equal(explicit.seeds[0].expanded, true);
  assert.deepEqual(explicit.requests.map((group) => group.groupId), ['module:wing']);
  assert.deepEqual(explicit.groups[0].memberIds, req.memberIds);

  // 显式指定一个未扩展的自然组（Phase 37 显式本会请求它）：联合规划不得变成 Phase 37 单独重跑
  const phase37Arm = planGroupCorrections(model, CATALOG, { contexts, groupId: 'module:arm' });
  assert.equal(phase37Arm.groups[0].selected, true, 'Phase 37 显式仍会选中未扩展的自然组');
  const explicitArm = planJointCorrections(frozenModel, CATALOG, { contexts, groupId: 'module:arm' });
  assert.equal(explicitArm.ok, true, JSON.stringify(explicitArm.errors));
  assertJointInvariants(explicitArm, model, phase37Arm);
  assert.deepEqual(explicitArm.requests, [], '未扩展的自然种子不得仅因显式指定而成为联合请求');
  assert.equal(explicitArm.groups[0].excluded.code, 'unchanged');
  assert.ok(explicitArm.seeds[0].blockers.some((issue) => issue.code === 'unchanged'));
  assert.equal(explicitArm.seeds[0].closureGroupId, 'module:arm');

  // 未知 / 非法选择器：明确报错，不伪造空成功
  const unknown = planJointCorrections(model, CATALOG, { contexts, groupId: 'module:no-such-module' });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((issue) => /group-id/.test(issue.code)), JSON.stringify(unknown.errors));
  assert.deepEqual(unknown.groups, []);
  assert.deepEqual(unknown.requests, []);
  assert.deepEqual(unknown.seeds, []);
  assert.equal(unknown.stats.seeds.reported, 0);
  assert.equal(unknown.stats.groups.uniqueUnions, 0);
  assert.equal(unknown.identityAccepted, false);

  const badSelector = planJointCorrections(model, CATALOG, { contexts, groupId: '   ' });
  assert.equal(badSelector.ok, false);
  assert.ok(badSelector.errors.some((issue) => /group-id/.test(issue.code)));

  // 非法输入路径不抛异常、不产生伪成功
  const badModel = planJointCorrections(null, CATALOG, {});
  assert.equal(badModel.ok, false);
  assert.ok(badModel.errors.length > 0);
  assert.deepEqual(badModel.groups, []);
  assert.deepEqual(badModel.seeds, []);
  assert.equal(badModel.identityAccepted, false);
});

// ═════════════════════════════════════════════════════════════════════════
// T02 扩展种子优先 + 并集残差（仅新增成员有 excess 也能选中）
// ═════════════════════════════════════════════════════════════════════════

test('T02 tower：扩展种子优先于已完整重复种子；并集残差覆盖新增成员；基线 external-dependent 由完整闭包清除', () => {
  const model = towerFixture();
  const contexts = towerAddedExcessContexts();
  const phase37 = planGroupCorrections(model, CATALOG, { contexts });
  const tower37 = phase37.groups.find((group) => group.groupId === 'module:tower');
  assert.equal(tower37.excluded.code, 'external-dependent');
  assert.ok(phase37.requests.every((row) => row.groupId !== 'module:tower'), 'Phase 37 不得请求有组外依赖的 module:tower');

  // 种子 module:tower 自身只有 t1/t2（都在前景内、无残差），残差信号只来自新增的 t3。
  const plan = planJointCorrections(model, CATALOG, { contexts });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assertJointInvariants(plan, model, phase37);

  assert.deepEqual(plan.requests.map((group) => group.groupId), ['module:tower']);
  const req = plan.requests[0];
  assert.deepEqual(req.memberIds, ['t1', 't2', 't3']);
  assert.deepEqual(req.seedMemberIds, ['t1', 't2']);
  assert.deepEqual(req.addedMemberIds, ['t3']);
  assert.deepEqual(req.steps, [{ kind: 'snap-child', partId: 't3', fromId: 't2' }]);
  assert.equal(req.selectionType, 'silhouette');
  assert.ok(req.residual.ownerPixels > 0);
  assert.ok(req.residual.excessViewCount > 0, '并集残差必须覆盖新增成员 t3 的 excess');
  assert.equal(req.blockers.length, 0);

  // 三个自然种子闭包到同一联合；扩展种子（module:tower）胜出为规范代表，而非已完整的 branch:t1 重复
  assert.deepEqual(req.seedGroupIds, ['branch:t1', 'branch:t2', 'module:tower']);
  assert.equal(plan.groups.length, 2);
  assert.deepEqual(plan.groups.map((group) => group.groupId), ['branch:base', 'module:tower']);
  assert.deepEqual(req.provenance.expandedSeeds, ['branch:t2', 'module:tower']);

  const seedMap = new Map(plan.seeds.map((seed) => [seed.groupId, seed]));
  for (const id of ['branch:t1', 'branch:t2', 'module:tower']) {
    assert.equal(seedMap.get(id).closureGroupId, 'module:tower', `${id} 必须合并到同一联合`);
    assert.deepEqual(seedMap.get(id).blockers, [], `${id} 合并到可请求联合后不得有阻断`);
  }
  assert.equal(seedMap.get('module:tower').baselineCode, 'external-dependent');
  assert.equal(seedMap.get('module:tower').expanded, true);
  assert.deepEqual(seedMap.get('module:tower').addedMemberIds, ['t3']);
  assert.equal(seedMap.get('branch:t2').baselineCode, 'declared-partial');
  assert.equal(seedMap.get('branch:t2').expanded, true);
  assert.deepEqual(seedMap.get('branch:t2').addedMemberIds, ['t1']);
  assert.equal(seedMap.get('branch:t1').baselineCode, null);
  assert.equal(seedMap.get('branch:t1').expanded, false);
  assert.deepEqual(seedMap.get('branch:t1').addedMemberIds, []);
  assert.equal(seedMap.get('branch:base').baselineCode, 'model-sized');

  // 显式指定与自动一致（可见且有并集残差 → 选中）
  const explicit = planJointCorrections(model, CATALOG, { contexts, groupId: 'module:tower' });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.groups.length, 1);
  assert.equal(explicit.groups[0].selected, true);
  assert.equal(explicit.groups[0].selectionType, 'explicit');
});

// ═════════════════════════════════════════════════════════════════════════
// T03 残差语义：healthy/no-signal、missing-only、unobserved、无 contexts、显式可见
// ═════════════════════════════════════════════════════════════════════════

test('T03 残差语义：联合整体 no-signal / missing-only / unobserved / 无 contexts；显式仅在已登记可见时请求', () => {
  const model = towerFixture();

  // a) healthy：联合整体轮廓无 excess / missing → 自动模式 residual-insufficient(no-signal)，不请求
  const healthy = towerHealthyContexts();
  const p37Healthy = planGroupCorrections(model, CATALOG, { contexts: healthy });
  const healthyPlan = planJointCorrections(model, CATALOG, { contexts: healthy });
  assert.equal(healthyPlan.ok, true);
  assertJointInvariants(healthyPlan, model, p37Healthy);
  assert.deepEqual(healthyPlan.requests, []);
  const towerRow = healthyPlan.groups.find((group) => group.groupId === 'module:tower');
  assert.equal(towerRow.selected, false);
  assert.equal(towerRow.excluded.code, 'residual-insufficient');
  assert.equal(towerRow.excluded.detail, 'no-signal');
  assert.ok(towerRow.blockers.some((issue) => issue.code === 'residual-insufficient'));
  assert.ok(towerRow.residual && towerRow.residual.ownerPixels > 0);
  assert.equal(towerRow.residual.excessViewCount, 0);
  assert.equal(towerRow.residual.missingViewCount, 0);
  assert.ok(healthyPlan.warnings.some((issue) => issue.code === 'no-joint-requests'));
  assert.ok(healthyPlan.warnings.every((issue) => issue.code !== 'no-group-requests'), '不照搬 Phase 37 的请求告警');
  const healthySeed = healthyPlan.seeds.find((seed) => seed.groupId === 'module:tower');
  assert.ok(healthySeed.blockers.some((issue) => issue.code === 'residual-insufficient'));
  assert.equal(healthySeed.closureGroupId, 'module:tower');

  // b) 显式指定：Phase 37 显式规则只看已登记可见（无需残差信号）→ 选中 explicit
  const explicitHealthy = planJointCorrections(model, CATALOG, { contexts: healthy, groupId: 'module:tower' });
  assert.equal(explicitHealthy.ok, true);
  assert.equal(explicitHealthy.groups.length, 1);
  assert.equal(explicitHealthy.groups[0].selected, true);
  assert.equal(explicitHealthy.groups[0].selectionType, 'explicit');
  assert.deepEqual(explicitHealthy.requests.map((group) => group.groupId), ['module:tower']);

  // c) missing-only：没有 excess，只有归属于联合整体的邻近缺失前景 → silhouette-missing
  const missing = towerMissingContexts();
  const p37Missing = planGroupCorrections(model, CATALOG, { contexts: missing });
  const missingPlan = planJointCorrections(model, CATALOG, { contexts: missing });
  assert.equal(missingPlan.ok, true);
  assertJointInvariants(missingPlan, model, p37Missing);
  assert.deepEqual(missingPlan.requests.map((group) => group.groupId), ['module:tower']);
  const missingRow = missingPlan.requests[0];
  assert.equal(missingRow.selectionType, 'silhouette-missing');
  assert.equal(missingRow.residual.excessViewCount, 0);
  assert.ok(missingRow.residual.missingViewCount > 0);
  assert.ok(missingRow.residual.missingPixels > 0);

  // d) unobserved：联合成员没有任何 owner 像素；自动与显式都不强行请求
  const unobserved = towerUnobservedContexts();
  const p37Unobserved = planGroupCorrections(model, CATALOG, { contexts: unobserved });
  const unobservedAuto = planJointCorrections(model, CATALOG, { contexts: unobserved });
  assert.equal(unobservedAuto.ok, true);
  assertJointInvariants(unobservedAuto, model, p37Unobserved);
  assert.deepEqual(unobservedAuto.requests, []);
  const unobservedRow = unobservedAuto.groups.find((group) => group.groupId === 'module:tower');
  assert.equal(unobservedRow.excluded.code, 'residual-insufficient');
  assert.equal(unobservedRow.excluded.detail, 'unobserved');
  const unobservedExplicit = planJointCorrections(model, CATALOG, { contexts: unobserved, groupId: 'module:tower' });
  assert.equal(unobservedExplicit.ok, true);
  assert.equal(unobservedExplicit.groups[0].selected, false);
  assert.equal(unobservedExplicit.groups[0].excluded.code, 'residual-insufficient');
  assert.equal(unobservedExplicit.groups[0].excluded.detail, 'unobserved');
  assert.deepEqual(unobservedExplicit.requests, []);

  // e) 未提供 contexts：自动模式如实缺证（不伪造信号），并保留 Phase 37 的缺证告警
  const p37NoCtx = planGroupCorrections(model, CATALOG, {});
  const noCtx = planJointCorrections(model, CATALOG, {});
  assert.equal(noCtx.ok, true);
  assertJointInvariants(noCtx, model, p37NoCtx);
  assert.deepEqual(noCtx.requests, []);
  assert.ok(noCtx.warnings.some((issue) => issue.code === 'contexts-absent'));
  assert.ok(noCtx.warnings.some((issue) => issue.code === 'no-joint-requests'));
  assert.equal(noCtx.groups.find((group) => group.groupId === 'module:tower').excluded.code, 'residual-insufficient');
  assert.equal(noCtx.groups.find((group) => group.groupId === 'module:tower').excluded.detail, 'unobserved');
});

// ═════════════════════════════════════════════════════════════════════════
// T04 硬锁来源 vs 内部 snap 依赖 / 机构保护 / effectiveLocked
// ═════════════════════════════════════════════════════════════════════════

test('T04 锁定来源区分：显式/已确认/真值锁/机构/支撑/未核实挂装 与内部 snap 依赖、effectiveLocked', () => {
  const contexts = towerAddedExcessContexts();

  const run = (model, opts = {}) => {
    const phase37 = planGroupCorrections(model, CATALOG, { contexts, ...opts });
    const plan = planJointCorrections(model, CATALOG, { contexts, ...opts });
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    assertJointInvariants(plan, model, phase37);
    const row = plan.groups.find((group) => group.groupId === 'module:tower');
    assert.ok(row, '必须保留 module:tower 联合行');
    return { plan, row };
  };

  // 内部 snap 依赖（含 p.mount === p.snap.on）不是锁：整组一起移动时合法
  const internal = towerFixture();
  internal.parts.find((part) => part.id === 't2').mount = 't1';
  internal.parts.find((part) => part.id === 't3').mount = 't2';
  const internalRun = run(internal);
  assert.equal(internalRun.row.locked, false);
  assert.equal(internalRun.row.selected, true);
  assert.deepEqual(internalRun.plan.requests.map((group) => group.groupId), ['module:tower']);

  const lockCases = [
    ['成员 locked:true（显式）', 'lock-explicit', (m) => { m.parts.find((part) => part.id === 't3').locked = true; }],
    ['成员 frozen:true（显式）', 'lock-explicit', (m) => { m.parts.find((part) => part.id === 't1').frozen = true; }],
    ['模型 protectedPartIds（显式/保护）', 'lock-explicit', (m) => { m.protectedPartIds = ['t3']; }],
    ['成员 lockedBy 说明（显式）', 'lock-explicit', (m) => { m.parts.find((part) => part.id === 't3').lockedBy = 'user-a'; }],
    ['成员 status:confirmed（已确认）', 'lock-confirmed', (m) => { m.parts.find((part) => part.id === 't2').status = 'confirmed'; }],
    ['成员 confirmedBy（已确认）', 'lock-confirmed', (m) => { m.parts.find((part) => part.id === 't3').confirmedBy = 'reviewer'; }],
    ['成员 userConfirmed:true（已确认）', 'lock-confirmed', (m) => { m.parts.find((part) => part.id === 't3').userConfirmed = true; }],
    ['model.lockedGroupIds 指定 module:tower（显式组锁）', 'lock-explicit', (m) => { m.lockedGroupIds = ['module:tower']; }],
    ['model.lockedGroupIds 指定合并种子 branch:t1（显式组锁）', 'lock-explicit', (m) => { m.lockedGroupIds = ['branch:t1']; }],
    ['mechanisms 运动件（机构保护）', 'mechanism', (m) => { m.mechanisms = [{ id: 'hinge1', parts: ['t3'] }]; }],
    ['restSupports 声明依赖（支撑约束）', 'lock-support', (m) => { m.restSupports = [{ part: 't3' }]; }],
    ['p.mount 与 snap.on 不一致（未核实挂装）', 'unsupported', (m) => { m.parts.find((part) => part.id === 't3').mount = 'base'; }],
    ['p.subassemblyAnchor（未核实 3D 锚装）', 'unsupported', (m) => { m.parts.find((part) => part.id === 't3').subassemblyAnchor = 't1'; }],
  ];

  const KIND_BY_CODE = {
    'lock-explicit': 'explicit',
    'lock-confirmed': 'confirmed',
    'lock-facts': 'lockedFacts',
    'lock-support': 'support',
    mechanism: 'mechanism',
    unsupported: 'unsupported',
  };

  for (const [label, expectedCode, mutate] of lockCases) {
    const model = towerFixture();
    mutate(model);
    const { plan, row } = run(model);
    assert.equal(row.locked, true, `${label}: 必须标记 locked`);
    assert.equal(row.selected, false, `${label}: 锁定组不得被选中`);
    assert.equal(row.excluded?.code, expectedCode, `${label}: 期望 ${expectedCode}，实得 ${JSON.stringify(row.excluded)}`);
    assert.deepEqual(plan.requests, [], `${label}: 不得发出任何联合请求`);
    assert.ok(row.blockers.some((issue) => issue.code === expectedCode), `${label}: blockers 必须含 ${expectedCode}`);
    assert.ok(Array.isArray(row.excluded.kinds) && row.excluded.kinds.includes(KIND_BY_CODE[expectedCode]), `${label}: excluded.kinds 必须区分锁定来源 ${JSON.stringify(row.excluded.kinds)}`);
    const seed = plan.seeds.find((row2) => row2.groupId === 'module:tower');
    assert.ok(seed.blockers.some((issue) => issue.code === expectedCode), `${label}: 种子行必须继承阻断`);
    assert.equal(seed.closureGroupId, 'module:tower', `${label}: 仍保留闭包引用以便诊断`);

    // 显式指定规范编号也不得强制解锁
    const explicit = run(model, { groupId: 'module:tower' });
    assert.equal(explicit.row.locked, true, `${label}: 显式指定不得强制解锁`);
    assert.equal(explicit.row.selected, false);
    assert.deepEqual(explicit.plan.requests, []);
  }

  // 运动/斜装字段的声明子组件同样按机构保护拒绝（不是人工锁）
  const motionSub = towerFixture({ subassemblies: [{ id: 'crown', parts: ['t3'], axis: [0, 1, 0] }] });
  const motionRun = run(motionSub);
  assert.equal(motionRun.row.excluded.code, 'mechanism');
  assert.ok(motionRun.row.blockers.some((issue) => issue.code === 'motion-subassembly'));

  // user-confirmed 真值锁（零件级）独立生效
  const factsPart = planJointCorrections(towerFixture(), CATALOG, {
    contexts,
    observations: { lockedFacts: [{ key: 'fact-part', authority: 'user-confirmed', partIds: ['t3'] }] },
  });
  assert.equal(factsPart.groups.find((group) => group.groupId === 'module:tower').excluded.code, 'lock-facts');
  assert.deepEqual(factsPart.requests, []);

  // 非 user-confirmed 的 lockedFacts 不被当作锁定事实（不猜测、不从叙述推断）
  const factsWeak = planJointCorrections(towerFixture(), CATALOG, {
    contexts,
    observations: { lockedFacts: [{ key: 'fact-weak', authority: 'inferred', partIds: ['t3'] }] },
  });
  assert.equal(factsWeak.groups.find((group) => group.groupId === 'module:tower').locked, false);
  assert.deepEqual(factsWeak.requests.map((group) => group.groupId), ['module:tower']);

  // review / locations 旁证：人工锁定与确认锁定生效；dependency-only effectiveLocked 不算人工锁
  const model = towerFixture();
  const withReview = (overrides) => planJointCorrections(model, CATALOG, { contexts, review: reviewFor(model, overrides) });
  const effOnly = withReview({ t3: { effectiveLocked: true } });
  assert.equal(effOnly.groups.find((group) => group.groupId === 'module:tower').locked, false);
  assert.deepEqual(effOnly.requests.map((group) => group.groupId), ['module:tower']);

  const reviewLocked = withReview({ t3: { locked: true } });
  assert.equal(reviewLocked.groups.find((group) => group.groupId === 'module:tower').excluded.code, 'lock-explicit');
  assert.deepEqual(reviewLocked.requests, []);

  const reviewConfirmed = withReview({ t2: { confirmedLock: true } });
  assert.equal(reviewConfirmed.groups.find((group) => group.groupId === 'module:tower').excluded.code, 'lock-confirmed');
  const reviewStatus = withReview({ t2: { status: 'confirmed' } });
  assert.equal(reviewStatus.groups.find((group) => group.groupId === 'module:tower').excluded.code, 'lock-confirmed');

  const withLocationLock = planJointCorrections(model, CATALOG, {
    contexts,
    locations: locationsFor(model, { t3: { inputLocked: true } }),
  });
  assert.equal(withLocationLock.groups.find((group) => group.groupId === 'module:tower').excluded.code, 'lock-explicit');
  assert.deepEqual(withLocationLock.requests, []);

  // 无效 review 直接报错（Phase 37 阶段校验透传）
  const badReview = planJointCorrections(model, CATALOG, { contexts, review: { ok: false, errors: [], parts: [] } });
  assert.equal(badReview.ok, false);
  assert.ok(badReview.errors.some((issue) => issue.code === 'review-not-ok'));
});

// ═════════════════════════════════════════════════════════════════════════
// T05 别名、合并安全与别名选择（不绕过组锁；显式别名使用实际请求编号）
// ═════════════════════════════════════════════════════════════════════════

test('T05 别名与合并安全：自然别名锁不因合并而失效；显式别名保留实际请求编号；拒绝别名绕过', () => {
  const contexts = aliasExcessContexts();
  const model = aliasFixture();
  const phase37 = planGroupCorrections(model, CATALOG, { contexts });
  const tower37 = phase37.groups.find((group) => group.groupId === 'module:tower');
  assert.deepEqual(tower37.aliases, ['branch:t1'], 'Phase 37 必须把 branch:t1 记为 module:tower 的自然别名');
  assert.ok(phase37.groups.every((group) => group.groupId !== 'branch:t1'), '别名的 Phase 37 行折叠于规范行');

  // 自动模式：module:S 与 module:tower 闭包合并为同一联合 {s0,t1,t2}；module:S 胜出（模块内字典序）
  const plan = planJointCorrections(model, CATALOG, { contexts });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assertJointInvariants(plan, model, phase37);
  assert.deepEqual(plan.requests.map((group) => group.groupId), ['module:S']);
  const req = plan.requests[0];
  assert.deepEqual(req.memberIds, ['s0', 't1', 't2']);
  assert.deepEqual(req.seedMemberIds, ['s0', 't2']);
  assert.deepEqual(req.addedMemberIds, ['t1']);
  assert.deepEqual(req.seedGroupIds, ['module:S', 'module:tower']);
  assert.deepEqual(req.componentIds, ['module:S', 'module:tower']);
  assert.equal(req.selectionType, 'silhouette');
  const seedMap = new Map(plan.seeds.map((seed) => [seed.groupId, seed]));
  assert.equal(seedMap.get('module:tower').baselineCode, 'declared-partial');
  assert.equal(seedMap.get('module:tower').closureGroupId, 'module:S');
  assert.equal(seedMap.get('module:tower').expanded, true);
  assert.deepEqual(seedMap.get('module:tower').addedMemberIds, ['s0']);
  assert.deepEqual(seedMap.get('module:S').blockers, []);

  // 显式别名：使用实际请求编号 branch:t1（不替换为规范 module:tower）；保留 canonicalGroupId 与自然别名
  const phase37Alias = planGroupCorrections(model, CATALOG, { contexts, groupId: 'branch:t1' });
  const explicitAlias = planJointCorrections(model, CATALOG, { contexts, groupId: 'branch:t1' });
  assert.equal(explicitAlias.ok, true, JSON.stringify(explicitAlias.errors));
  assertJointInvariants(explicitAlias, model, phase37Alias);
  assert.equal(explicitAlias.groups.length, 1);
  const aliasRow = explicitAlias.groups[0];
  assert.equal(aliasRow.groupId, 'branch:t1', '显式别名必须保留实际请求编号');
  assert.notEqual(aliasRow.groupId, 'module:tower');
  assert.equal(aliasRow.source, 'branch');
  assert.deepEqual(aliasRow.aliases, ['module:tower']);
  assert.equal(aliasRow.canonicalGroupId, 'module:tower');
  assert.deepEqual(aliasRow.seedGroupIds, ['branch:t1']);
  assert.deepEqual(aliasRow.memberIds, ['s0', 't1', 't2']);
  assert.deepEqual(aliasRow.addedMemberIds, ['s0']);
  assert.equal(aliasRow.selected, true);
  assert.equal(aliasRow.selectionType, 'explicit');
  assert.deepEqual(explicitAlias.seeds.map((seed) => seed.groupId), ['branch:t1']);
  assert.equal(explicitAlias.seeds[0].closureGroupId, 'branch:t1');
  assert.equal(explicitAlias.seeds[0].expanded, true);
  assert.deepEqual(explicitAlias.requests.map((group) => group.groupId), ['branch:t1']);

  // 显式规范编号 module:tower：别名仍列在 aliases 中，规范化别名可被锁定检查发现
  const explicitCanonical = planJointCorrections(model, CATALOG, { contexts, groupId: 'module:tower' });
  assert.equal(explicitCanonical.ok, true);
  assert.equal(explicitCanonical.groups[0].groupId, 'module:tower');
  assert.deepEqual(explicitCanonical.groups[0].aliases, ['branch:t1']);

  // 别名绕过拒绝（1）：在自然别名 branch:t1 上声明的组锁必须阻断合并后的 module:S 联合
  const aliasLocked = aliasFixture({ lockedGroupIds: ['branch:t1'] });
  const aliasLockedPlan = planJointCorrections(aliasLocked, CATALOG, { contexts });
  assert.equal(aliasLockedPlan.ok, true);
  const sRow = aliasLockedPlan.groups.find((group) => group.groupId === 'module:S');
  assert.equal(sRow.locked, true, '别名上的组锁必须作用于合并后的联合');
  assert.equal(sRow.excluded.code, 'lock-explicit');
  assert.ok(sRow.blockers.some((issue) => issue.code === 'lock-explicit' && issue.msg.includes('branch:t1')));
  assert.deepEqual(aliasLockedPlan.requests, []);

  // 别名绕过拒绝（2）：规范组锁 module:tower 阻断显式别名 branch:t1 的联合请求
  const canonLocked = aliasFixture({ lockedGroupIds: ['module:tower'] });
  const canonLockedAlias = planJointCorrections(canonLocked, CATALOG, { contexts, groupId: 'branch:t1' });
  assert.equal(canonLockedAlias.ok, true, JSON.stringify(canonLockedAlias.errors));
  const lockedAliasRow = canonLockedAlias.groups[0];
  assert.equal(lockedAliasRow.groupId, 'branch:t1');
  assert.equal(lockedAliasRow.locked, true, '规范组锁必须阻断别名选择');
  assert.equal(lockedAliasRow.excluded.code, 'lock-explicit');
  assert.equal(lockedAliasRow.selected, false);
  assert.deepEqual(canonLockedAlias.requests, []);
  assert.deepEqual(canonLockedAlias.seeds[0].blockers.map((issue) => issue.code), ['lock-explicit']);

  // 别名绕过拒绝（3）：别名上的真值锁（lockedFacts groupIds）阻断合并联合
  const factsAlias = planJointCorrections(model, CATALOG, {
    contexts,
    observations: { lockedFacts: [{ key: 'alias-fact', authority: 'user-confirmed', groupIds: ['branch:t1'] }] },
  });
  assert.equal(factsAlias.groups.find((group) => group.groupId === 'module:S').excluded.code, 'lock-facts');
  assert.deepEqual(factsAlias.requests, []);

  // 未知别名 / 不存在编号：明确报错
  for (const bad of ['branch:nope', 'module:tower-2']) {
    const res = planJointCorrections(model, CATALOG, { contexts, groupId: bad });
    assert.equal(res.ok, false, bad);
    assert.ok(res.errors.some((issue) => /group-id/.test(issue.code)), JSON.stringify(res.errors));
    assert.deepEqual(res.seeds, []);
    assert.deepEqual(res.groups, []);
  }
});

// ═════════════════════════════════════════════════════════════════════════
// T06 子集/拆分/单单元扩展/未知成员 拒绝
// ═════════════════════════════════════════════════════════════════════════

test('T06 拒绝：嵌套子模块子集缺子成员、单一声明单元内扩展、未知成员引用（结构化阻断保留）', () => {
  // a) 嵌套模块：module:child={c1,c2} 是 module:parent={p0,c1,c2} 的真子集 → incomplete-children
  const nested = nestedFixture();
  const nestedCtx = nestedExcessContexts();
  const p37Nested = planGroupCorrections(nested, CATALOG, { contexts: nestedCtx });
  const nestedPlan = planJointCorrections(nested, CATALOG, { contexts: nestedCtx });
  assert.equal(nestedPlan.ok, true, JSON.stringify(nestedPlan.errors));
  assertJointInvariants(nestedPlan, nested, p37Nested);
  assert.deepEqual(nestedPlan.requests, []);
  const childRow = nestedPlan.groups.find((group) => group.groupId === 'module:child');
  assert.ok(childRow, 'module:child 行必须保留用于诊断');
  assert.equal(childRow.selected, false);
  assert.equal(childRow.excluded.code, 'incomplete-children');
  assert.ok(childRow.blockers.some((issue) => issue.code === 'incomplete-children'));
  assert.deepEqual(childRow.memberIds, ['c1', 'c2']);
  assert.deepEqual(childRow.addedMemberIds, []);
  const childSeed = nestedPlan.seeds.find((seed) => seed.groupId === 'module:child');
  assert.equal(childSeed.closureGroupId, 'module:child');
  assert.ok(childSeed.blockers.some((issue) => issue.code === 'incomplete-children'));
  assert.ok(nestedPlan.warnings.some((issue) => issue.code === 'no-joint-requests'));

  // b) 单一声明单元内的扩展：branch:u1 闭包补全为整个 module:box → no-joint-structure
  const single = singleUnitFixture();
  const singleCtx = singleUnitExcessContexts();
  const p37Single = planGroupCorrections(single, CATALOG, { contexts: singleCtx });
  const singlePlan = planJointCorrections(single, CATALOG, { contexts: singleCtx });
  assert.equal(singlePlan.ok, true, JSON.stringify(singlePlan.errors));
  assertJointInvariants(singlePlan, single, p37Single);
  assert.deepEqual(singlePlan.requests, []);
  const unitRow = singlePlan.groups.find((group) => group.groupId === 'branch:u1');
  assert.ok(unitRow, '扩展代表 branch:u1 行必须保留用于诊断');
  assert.equal(unitRow.selected, false);
  assert.equal(unitRow.excluded.code, 'no-joint-structure');
  assert.deepEqual(unitRow.memberIds, ['u1', 'u2', 'u3']);
  assert.deepEqual(unitRow.seedMemberIds, ['u1', 'u3']);
  assert.deepEqual(unitRow.addedMemberIds, ['u2']);
  assert.deepEqual(unitRow.seedGroupIds, ['branch:u1', 'module:box']);
  assert.ok(unitRow.blockers.some((issue) => issue.code === 'no-joint-structure'));
  assert.ok(unitRow.residual && unitRow.residual.excessViewCount > 0, '有残差也必须因单单元扩展被拒');
  const unitSeedMap = new Map(singlePlan.seeds.map((seed) => [seed.groupId, seed]));
  assert.equal(unitSeedMap.get('branch:u1').baselineCode, 'declared-partial');
  assert.equal(unitSeedMap.get('branch:u1').expanded, true);
  assert.equal(unitSeedMap.get('branch:u1').closureGroupId, 'branch:u1');
  assert.equal(unitSeedMap.get('module:box').closureGroupId, 'branch:u1', '已完整重复种子合并到扩展代表的联合');
  assert.equal(unitSeedMap.get('module:box').expanded, false);
  assert.ok(unitSeedMap.get('module:box').blockers.some((issue) => issue.code === 'no-joint-structure'));

  // c) 声明成员含未知实例：Phase 37 membership-invalid 基线 + B 拓扑阻断 unknown-member-reference 传播
  const ghost = ghostFixture();
  const ghostCtx = twoViews((s) => {
    s.paint('base', 2, 14, 22, 20);
    s.paint('g1', 4, 10, 10, 14);
    s.paint('g2', 10, 10, 16, 14, { fg: false });
  });
  const p37Ghost = planGroupCorrections(ghost, CATALOG, { contexts: ghostCtx });
  const ghost37 = p37Ghost.groups.find((group) => group.groupId === 'module:ghost');
  assert.equal(ghost37.excluded.code, 'membership-invalid');
  const ghostPlan = planJointCorrections(ghost, CATALOG, { contexts: ghostCtx });
  assert.equal(ghostPlan.ok, true, JSON.stringify(ghostPlan.errors));
  assertJointInvariants(ghostPlan, ghost, p37Ghost);
  assert.deepEqual(ghostPlan.requests, []);
  const ghostRow = ghostPlan.groups.find((group) => group.groupId === 'module:ghost');
  assert.equal(ghostRow.selected, false);
  assert.equal(ghostRow.excluded.code, 'membership-invalid');
  assert.ok(ghostRow.blockers.some((issue) => issue.code === 'unknown-member-reference'), JSON.stringify(ghostRow.blockers));
  const ghostSeed = ghostPlan.seeds.find((seed) => seed.groupId === 'module:ghost');
  assert.equal(ghostSeed.baselineCode, 'membership-invalid');
  assert.equal(ghostSeed.closureGroupId, 'module:ghost');
  assert.ok(ghostSeed.blockers.some((issue) => issue.code === 'unknown-member-reference'));
});

// ═════════════════════════════════════════════════════════════════════════
// T07 rankGroupCorrections 接受联合输出：回归否决、矛盾拒绝、并列弃权、重叠冲突阻止并推
// ═════════════════════════════════════════════════════════════════════════

test('T07 rank 集成：唯一候选、真实回归否决、自相矛盾拒绝、并列弃权与重叠联合冲突', () => {
  // 单联合计划（wing）
  const wing = wingFixture();
  const wingCtx = wingExcessContexts();
  const wingPhase37 = planGroupCorrections(wing, CATALOG, { contexts: wingCtx });
  const wingPlan = planJointCorrections(wing, CATALOG, { contexts: wingCtx });
  const wingReq = wingPlan.requests[0];
  assert.equal(wingReq.groupId, 'module:wing');

  // 1) 唯一改善候选：rank 接受联合计划输出并给出 review-candidate
  {
    const trial = feasibleTrial('t-win', wingReq, wing, 'base');
    const comp = groupComp('t-win', 'module:wing', 'improved', improvedViews('ph-ok'));
    const ranked = rankGroupCorrections(wingPlan, physicalOf([trial]), visualOf([comp]));
    assert.equal(ranked.ok, true, JSON.stringify(ranked.errors));
    assert.equal(ranked.decisions.length, wingPlan.groups.length);
    const decision = ranked.decisions.find((row) => row.groupId === 'module:wing');
    assert.equal(decision.status, 'review-candidate');
    assert.equal(decision.trialId, 't-win');
    assert.deepEqual(decision.memberIds, wingReq.memberIds, '决策成员必须是完整联合成员集');
    assert.equal(decision.identityAccepted, false);
    assert.ok(ranked.actions.some((action) => action.code === 'group-correction-review-candidate' && action.groupId === 'module:wing'));
    for (const other of ranked.decisions.filter((row) => row.groupId !== 'module:wing')) assert.notEqual(other.status, 'review-candidate');
  }

  // 2) 真实回归否决：比较结论 regressed → 无 improved，不产生候选
  {
    const trial = feasibleTrial('t-reg', wingReq, wing, 'base');
    const comp = groupComp('t-reg', 'module:wing', 'regressed', [
      compView('ph-r1', 'regression', 0, { az: 0, lostPixels: 9 }),
      compView('ph-r2', 'regression', 1, { az: 180, lostPixels: 7 }),
    ]);
    const ranked = rankGroupCorrections(wingPlan, physicalOf([trial]), visualOf([comp]));
    assert.equal(ranked.ok, true, JSON.stringify(ranked.errors));
    const decision = ranked.decisions.find((row) => row.groupId === 'module:wing');
    assert.equal(decision.status, 'keep');
    assert.equal(decision.trialId, null);
    assert.ok(!ranked.actions.some((action) => action.code === 'group-correction-review-candidate'));
  }

  // 3) 自相矛盾：verdict=improved 却带回归视角 → 排名拒绝，不给候选
  {
    const trial = feasibleTrial('t-bad', wingReq, wing, 'base');
    const comp = groupComp('t-bad', 'module:wing', 'improved', [
      compView('ph-b1', 'support', 0, { az: 0, gainedPixels: 10 }),
      compView('ph-b2', 'regression', 1, { az: 180, lostPixels: 6 }),
    ]);
    const ranked = rankGroupCorrections(wingPlan, physicalOf([trial]), visualOf([comp]));
    assert.equal(ranked.ok, false);
    assert.ok(ranked.errors.some((issue) => issue.code === 'comparison-contradictory'), JSON.stringify(ranked.errors));
    assert.deepEqual(ranked.decisions, []);
    assert.deepEqual(ranked.actions, []);
  }

  // 4) 并列弃权：两个可行试换改善度完全并列且证据不同 → ambiguous，不按顺序决胜
  {
    const t1 = feasibleTrial('t-1', wingReq, wing, 'base');
    const t2 = feasibleTrial('t-2', wingReq, wing, 'base', {
      changes: wingReq.memberIds.map((partId) => {
        const part = wing.parts.find((row) => row.id === partId);
        return {
          partId,
          before: { part: part.part, at: part.at.slice(), rot: 0, up: '+y' },
          after: { part: part.part, at: [part.at[0], part.at[1] + 0, part.at[2] + 1], rot: 0, up: '+y' },
        };
      }),
    });
    const comp1 = groupComp('t-1', 'module:wing', 'improved', [
      compView('ph-1a', 'support', 0, { az: 0, gainedPixels: 8 }),
      compView('ph-1b', 'support', 1, { az: 180, gainedPixels: 6 }),
    ]);
    const comp2 = groupComp('t-2', 'module:wing', 'improved', [
      compView('ph-2a', 'support', 0, { az: 90, gainedPixels: 8 }),
      compView('ph-2b', 'support', 1, { az: 270, gainedPixels: 6 }),
    ]);
    const ranked = rankGroupCorrections(wingPlan, physicalOf([t1, t2]), visualOf([comp1, comp2]));
    assert.equal(ranked.ok, true, JSON.stringify(ranked.errors));
    const decision = ranked.decisions.find((row) => row.groupId === 'module:wing');
    assert.equal(decision.status, 'ambiguous');
    assert.equal(decision.trialId, null);
    assert.deepEqual(decision.competingTrialIds, ['t-1', 't-2']);
    assert.ok(!ranked.actions.some((action) => action.code === 'group-correction-review-candidate'));
  }

  // 5) 重叠联合：module:X 与 module:Y 的联合成员重叠 → 两个获胜者都改判 ambiguous/overlapConflict，不并推
  {
    const chain = chainFixture();
    const chainCtx = chainExcessContexts();
    const chainPhase37 = planGroupCorrections(chain, CATALOG, { contexts: chainCtx });
    const chainPlan = planJointCorrections(chain, CATALOG, { contexts: chainCtx });
    assert.equal(chainPlan.ok, true, JSON.stringify(chainPlan.errors));
    assertJointInvariants(chainPlan, chain, chainPhase37);
    assert.deepEqual(chainPlan.requests.map((group) => group.groupId), ['module:X', 'module:Y']);
    const reqX = chainPlan.requests.find((group) => group.groupId === 'module:X');
    const reqY = chainPlan.requests.find((group) => group.groupId === 'module:Y');
    assert.deepEqual(reqX.memberIds, ['x1', 'x2', 'x3', 'y1', 'z1']);
    assert.deepEqual(reqY.memberIds, ['x3', 'y1', 'z1']);
    assert.deepEqual(reqX.addedMemberIds, ['x3', 'y1', 'z1']);
    assert.deepEqual(reqY.addedMemberIds, ['z1']);
    const overlap = reqX.memberIds.filter((id) => reqY.memberIds.includes(id));
    assert.deepEqual(overlap, ['x3', 'y1', 'z1']);

    const trialX = feasibleTrial('tx', reqX, chain, 'base', { anchorPart: 'x1' });
    const trialY = feasibleTrial('ty', reqY, chain, 'x2', { anchorPart: 'x3' });
    const compX = groupComp('tx', 'module:X', 'improved', improvedViews('ph-x'));
    const compY = groupComp('ty', 'module:Y', 'improved', improvedViews('ph-y'));
    const ranked = rankGroupCorrections(chainPlan, physicalOf([trialX, trialY]), visualOf([compX, compY]));
    assert.equal(ranked.ok, true, JSON.stringify(ranked.errors));
    assert.equal(ranked.decisions.length, chainPlan.groups.length);
    const decX = ranked.decisions.find((row) => row.groupId === 'module:X');
    const decY = ranked.decisions.find((row) => row.groupId === 'module:Y');
    assert.equal(decX.status, 'ambiguous');
    assert.equal(decY.status, 'ambiguous');
    assert.equal(decX.overlapConflict, true);
    assert.equal(decY.overlapConflict, true);
    assert.deepEqual(decX.competingTrialIds, ['tx', 'ty']);
    assert.deepEqual(decY.competingTrialIds, ['tx', 'ty']);
    assert.equal(decX.trialId, null);
    assert.equal(decY.trialId, null);
    assert.ok(!ranked.decisions.some((row) => row.status === 'review-candidate'));
    const conflictActions = ranked.actions.filter((action) => action.code === 'group-correction-overlap-conflict');
    assert.deepEqual(conflictActions.map((action) => action.groupId).sort(), ['module:X', 'module:Y']);
    assert.equal(ranked.stats.overlapConflicts, 1);
  }
});

// ═════════════════════════════════════════════════════════════════════════
// T08 请求配额与显式省略统计（25 个可请求联合 → 24 个请求 + 1 个 request-budget）
// ═════════════════════════════════════════════════════════════════════════

function budgetFixture(n) {
  const parts = [];
  const modules = [];
  const bases = Math.ceil(n / 2);
  for (let b = 0; b < bases; b += 1) parts.push(p(`base${b}`, '3007', [b * 2, 0, 0]));
  for (let m = 0; m < n; m += 1) {
    const baseIndex = Math.floor(m / 2);
    const z = (m % 2) * 4;
    modules.push({ id: `m${m}`, parts: [`p1_${m}`, `p2_${m}`] });
    parts.push(p(`p1_${m}`, '3001', [baseIndex * 2, 3, z], { snap: { on: `base${baseIndex}` }, module: `m${m}` }));
    parts.push(p(`p2_${m}`, '3001', [baseIndex * 2, 6, z], { snap: { on: `p1_${m}` }, module: `m${m}` }));
    parts.push(p(`p3_${m}`, '3005', [baseIndex * 2, 9, z], { snap: { on: `p2_${m}` } }));
  }
  return modelOf(parts, { modules });
}

test('T08 优先级与显式省略：25 个扩展联合竞争 24 个请求配额，截断项明确标记 request-budget', () => {
  const n = 25;
  const model = budgetFixture(n);
  const contexts = [];
  for (let m = 0; m < n; m += 1) {
    const scene = makeScene({ photoId: `ph-${m}`, az: (m % 4) * 90, el: (m % 2) * 10 });
    scene.paint(`p1_${m}`, 4, 8, 12, 12);
    scene.paint(`p2_${m}`, 4, 4, 12, 8);
    scene.paint(`p3_${m}`, 4, 0, 12, 4, { fg: false });
    contexts.push(scene.context());
  }
  const phase37 = planGroupCorrections(model, CATALOG, { contexts });
  const plan = planJointCorrections(model, CATALOG, { contexts });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assertJointInvariants(plan, model, phase37);

  assert.equal(JOINT_PLAN_THRESHOLDS.maxRequests, 24);
  assert.equal(plan.stats.seeds.reported, phase37.groups.length);
  assert.equal(plan.stats.groups.uniqueUnions, 38);
  assert.equal(plan.stats.groups.emitted, 38);
  assert.equal(plan.stats.groups.expanded, 25);
  assert.equal(plan.stats.groups.selected, 24);
  assert.equal(plan.requests.length, 24);
  assert.equal(plan.stats.groups.requestBudgetTruncated, 1);
  assert.ok(plan.warnings.some((issue) => issue.code === 'joint-request-budget-truncated'));
  for (const request of plan.requests) {
    assert.equal(request.selected, true);
    assert.equal(request.excluded, null);
    assert.equal(request.selectionType, 'silhouette');
    assert.equal(request.memberIds.length, 3);
    assert.equal(request.addedMemberIds.length, 1);
  }

  // 被截断的联合（module:m9）明确带 request-budget，不静默丢弃
  const truncated = plan.groups.filter((group) => group.excluded?.code === 'request-budget');
  assert.equal(truncated.length, 1);
  const cut = truncated[0];
  assert.equal(cut.groupId, 'module:m9');
  assert.equal(cut.selected, false);
  assert.equal(cut.selectionType, 'silhouette', '截断项保留其选择类型以便复核');
  assert.ok(cut.blockers.some((issue) => issue.code === 'request-budget'));
  assert.ok(cut.residual && cut.residual.excessViewCount > 0, '截断项仍有可见残差');
  assert.deepEqual(cut.memberIds, ['p1_9', 'p2_9', 'p3_9']);
  const cutSeeds = plan.seeds.filter((seed) => seed.closureGroupId === 'module:m9');
  assert.ok(cutSeeds.length >= 1);
  for (const seed of cutSeeds) assert.ok(seed.blockers.some((issue) => issue.code === 'request-budget'), `${seed.groupId} 必须继承 request-budget 阻断`);
  const full = plan.groups.find((group) => group.groupId === 'module:m0');
  assert.equal(full.selected, true);

  // 不变量与确定性（含统计口径）
  const again = planJointCorrections(model, CATALOG, { contexts });
  assert.deepEqual(again, plan);
  assert.equal(plan.stats.groups.excludedByCode['request-budget'], 1);
  assert.equal(plan.stats.seeds.allowed, plan.seeds.filter((seed) => seed.blockers.length === 0).length);
  assert.ok(plan.stats.seeds.blocked >= cutSeeds.length);
});

// ═════════════════════════════════════════════════════════════════════════
// T09 locations inputLocked 聚合来源区分（派生确认不伪装成显式锁；真实显式保留；独立 inputLocked 仍阻断）
// ═════════════════════════════════════════════════════════════════════════

test('T09 locations inputLocked 聚合来源：confirmed 派生的 inputLocked 不虚构显式锁，真实显式保留，独立 inputLocked 仍阻断，lockedFacts 保持类型', () => {
  const contexts = towerAddedExcessContexts();

  const run = (model, overrides = {}, observations = null) => {
    const locations = locationsFor(model, overrides);
    const phase37 = planGroupCorrections(model, CATALOG, { contexts, locations, ...(observations ? { observations } : {}) });
    const plan = planJointCorrections(model, CATALOG, { contexts, locations, ...(observations ? { observations } : {}) });
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    assertJointInvariants(plan, model, phase37);
    const row = plan.groups.find((group) => group.groupId === 'module:tower');
    assert.ok(row, '必须保留 module:tower 联合行');
    return { plan, phase37, row };
  };

  // a) 仅 confirmed 成员 + 融合层派生 inputLocked（fuse-locations 聚合：status==='confirmed'）：
  //    不得凭空提升为 lock-explicit；主来源必须是 lock-confirmed。
  const confirmedModel = towerFixture();
  confirmedModel.parts.find((part) => part.id === 't2').status = 'confirmed';
  const a = run(confirmedModel, {
    t2: { inputLocked: true, inputStatus: 'confirmed' },
    t3: { inputLocked: true, inputStatus: 'confirmed' },
  });
  assert.equal(a.row.locked, true);
  assert.equal(a.row.selected, false);
  assert.equal(a.row.excluded.code, 'lock-confirmed', '派生 inputLocked 不得把 confirmed 伪装成 lock-explicit');
  assert.deepEqual(a.row.excluded.kinds, ['confirmed']);
  assert.ok(a.row.blockers.some((issue) => issue.code === 'lock-confirmed'));
  assert.ok(a.row.blockers.every((issue) => issue.code !== 'lock-explicit'), '不得虚构 lock-explicit 阻断');
  assert.ok(a.row.reasons.some((line) => line.includes('lock-confirmed')));
  assert.ok(a.row.reasons.every((line) => !line.includes('lock-explicit')));
  assert.deepEqual(a.plan.requests, [], '保护强度不变：仍然阻断/不产生请求');
  assert.equal(a.plan.seeds.find((seed) => seed.groupId === 'module:tower').baselineCode, 'locked');
  // Phase 37 输出/文案不变：仍同时列出 locations 输入 inputLocked 与 status:confirmed，并判 locked
  const p37row = a.phase37.groups.find((group) => group.groupId === 'module:tower');
  assert.equal(p37row.excluded.code, 'locked');
  assert.ok(p37row.excluded.msg.includes('locations 输入 inputLocked'), p37row.excluded.msg);
  assert.ok(p37row.excluded.msg.includes('status:confirmed'), p37row.excluded.msg);
  // 但在联合侧派生 inputLocked 归入 confirmed 文案（不新增显式锁语义）
  assert.equal(a.plan.seeds.find((seed) => seed.groupId === 'module:tower').blockers.some((issue) => issue.code === 'lock-explicit'), false);

  // b) 真实显式锁（locked:true）与 confirmed 同时存在：保留 explicit 为主来源
  const bothModel = towerFixture();
  bothModel.parts.find((part) => part.id === 't2').status = 'confirmed';
  bothModel.parts.find((part) => part.id === 't2').locked = true;
  const b = run(bothModel, { t2: { inputLocked: true, inputStatus: 'confirmed' } });
  assert.equal(b.row.locked, true);
  assert.equal(b.row.excluded.code, 'lock-explicit', '真实显式锁必须保留为主来源');
  assert.deepEqual(b.row.excluded.kinds, ['explicit', 'confirmed']);
  assert.ok(b.row.blockers.some((issue) => issue.code === 'lock-explicit'));
  assert.ok(b.row.blockers.some((issue) => issue.code === 'lock-confirmed'));
  assert.deepEqual(b.plan.requests, []);

  // b2) 复核人工锁（review locked）+ confirmed + 派生 inputLocked：真实显式同样保留
  const reviewModel = towerFixture();
  reviewModel.parts.find((part) => part.id === 't2').status = 'confirmed';
  const reviewLocations = locationsFor(reviewModel, { t2: { inputLocked: true, inputStatus: 'confirmed' } });
  const reviewRow = reviewFor(reviewModel, { t1: { locked: true } });
  const reviewPhase37 = planGroupCorrections(reviewModel, CATALOG, { contexts, locations: reviewLocations, review: reviewRow });
  const reviewPlan = planJointCorrections(reviewModel, CATALOG, { contexts, locations: reviewLocations, review: reviewRow });
  assert.equal(reviewPlan.ok, true, JSON.stringify(reviewPlan.errors));
  assertJointInvariants(reviewPlan, reviewModel, reviewPhase37);
  const reviewGroup = reviewPlan.groups.find((group) => group.groupId === 'module:tower');
  assert.equal(reviewGroup.excluded.code, 'lock-explicit');
  assert.deepEqual(reviewGroup.excluded.kinds, ['explicit', 'confirmed']);
  assert.deepEqual(reviewPlan.requests, []);

  // c) 独立无法解释的 inputLocked（locations 无 inputStatus、模型无其他证据）仍必须阻断，保持显式输入锁语义
  const cModel = towerFixture();
  const c = run(cModel, { t3: { inputLocked: true } });
  assert.equal(c.row.locked, true);
  assert.equal(c.row.selected, false);
  assert.equal(c.row.excluded.code, 'lock-explicit');
  assert.deepEqual(c.row.excluded.kinds, ['explicit']);
  assert.ok(c.row.blockers.some((issue) => issue.code === 'lock-explicit'));
  assert.deepEqual(c.plan.requests, []);

  // d) lockedFacts 保持独立类型（不被 locations 聚合改写成 explicit / confirmed）
  {
    const model = towerFixture();
    const locations = locationsFor(model, {});
    const observations = { lockedFacts: [{ key: 'fact-t3', authority: 'user-confirmed', partIds: ['t3'] }] };
    const phase37 = planGroupCorrections(model, CATALOG, { contexts, locations, observations });
    const plan = planJointCorrections(model, CATALOG, { contexts, locations, observations });
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    assertJointInvariants(plan, model, phase37);
    const row = plan.groups.find((group) => group.groupId === 'module:tower');
    assert.equal(row.excluded.code, 'lock-facts');
    assert.deepEqual(row.excluded.kinds, ['lockedFacts']);
    assert.ok(row.blockers.some((issue) => issue.code === 'lock-facts'));
    assert.deepEqual(plan.requests, []);
  }

  // e) 飞行模型同类组合（confirmed + 机构运动成员 + 派生 inputLocked）：主来源 lock-confirmed，
  //    mechanism 阻断仍保留，不得出现 lock-explicit。
  const mixModel = towerFixture({ mechanisms: [{ id: 'hinge1', parts: ['t3'] }] });
  mixModel.parts.find((part) => part.id === 't2').status = 'confirmed';
  const e = run(mixModel, {
    t2: { inputLocked: true, inputStatus: 'confirmed' },
    t3: { inputLocked: true, inputStatus: 'confirmed' },
  });
  assert.equal(e.row.locked, true);
  assert.equal(e.row.excluded.code, 'lock-confirmed', 'confirmed 优先于 mechanism，且不得被派生 inputLocked 提升为 explicit');
  assert.deepEqual(e.row.excluded.kinds, ['confirmed', 'mechanism']);
  assert.ok(e.row.blockers.some((issue) => issue.code === 'mechanism'));
  assert.ok(e.row.blockers.every((issue) => issue.code !== 'lock-explicit'));
  assert.deepEqual(e.plan.requests, []);
});
