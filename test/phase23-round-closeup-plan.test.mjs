// Phase 23-A：真实特写网格相机规划的接口 / 判据 / 负例测试。
//
// 诚实声明：
//  · 目录与零件几何是**真实**的（`test/helpers/structure-fixture.mjs` 的 CATALOG，真实 `partBoxes`
//    多盒、真实 4073 圆板条目 `kind:'round'`），模型落位与 `physical` 标志由本文件构造 ——
//    `physical.valid` 是夹具**声明**的，23-A 只按契约读它，不做物理复验（那是 21-C/21-D 的职责）。
//  · 本文件**没有任何照片**：规划器不读像素，夹具网格里的 `colorViews` 是空数组。
//    `projectVoxelToView` 按 `src/core/visual-hull.js` 的 `alignMode:'ndc'` 分支独立实现一份，
//    专门用来**独立复核**规划器给出的相机确实把整组候选投进了画幅并留出安全边距。
//  · 因此这里的「完整入镜 / 表面可见」都只是**几何预测**，不构成照片支持率声明。
//  · 判据复核（`recountTwoView`）是测试内独立实现，不复用规划器的任何代码。
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeRetakeCamera } from '../tools/retake-visibility.mjs';
import { planRoundRetakes } from '../tools/round-retake-planner.mjs';
import { planRoundCloseups } from '../tools/round-closeup-plan.mjs';
import { CATALOG } from './helpers/structure-fixture.mjs';

// ── 夹具工具 ────────────────────────────────────────────────────────────────

const PLATE = 0.4;
const P = (id, part, color, at, rot = 0) => ({ id, part, color, at: [...at], rot });
const modelOf = (parts) => ({ format: 'brickbuild', parts });
const deg = (v) => (v * Math.PI) / 180;
const dirOf = (az, el) => [
  Math.sin(deg(az)) * Math.cos(deg(el)),
  Math.sin(deg(el)),
  Math.cos(deg(az)) * Math.cos(deg(el)),
];
const absDot = (a, b) => Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);

/** 22-A 的固定三张方向（真实机位表里的 (45,30)/(165,30)/(285,30)，两两非共线）。 */
const POSES = Object.freeze([
  Object.freeze({ photoId: 'retake-45-30', az: 45, el: 30 }),
  Object.freeze({ photoId: 'retake-165-30', az: 165, el: 30 }),
  Object.freeze({ photoId: 'retake-285-30', az: 285, el: 30 }),
]);

/**
 * 同 `src/core/visual-hull.js` 的 `projectVoxelToView`：`ndc` 分支，无 perspective
 * （`distance = null`）。只用于测试里独立复核像素位置，规划器不依赖它。
 */
function ndcProject(view, vx, vy, vz, round = Math.round) {
  const { cam, w, h } = view;
  const dx = vx - cam.cx, dy = vy - cam.cy, dz = vz - cam.cz;
  const xc = dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2];
  const yc = dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2];
  return [round(((xc / cam.hw) + 1) * 0.5 * (w - 1)), round((1 - (yc / cam.hh)) * 0.5 * (h - 1))];
}

const makeGrid = (dims) => ({
  ...dims,
  colorViews: [],
  projectVoxelToView: (vx, vy, vz, view, round = Math.round) => ndcProject(view, vx, vy, vz, round),
});

/** 一张特写 → 与 `grid.colorViews` 同构的 ndc 视图（用于独立投影复核）。 */
const viewOfShot = (shot) => ({
  photoId: shot.photoId,
  az: shot.az,
  el: shot.el,
  roll: 0,
  w: shot.size,
  h: shot.size,
  cam: shot.cam,
  bbox: null,
  alignMode: 'ndc',
  uniform: null,
  distance: null,
});

/** 圆板格在取景里的保守外框：整格名义外接盒 + 顶面以上的凸点余量（与规划器同一把尺子）。 */
const frameCorners = (cell, studPlate) => {
  const [x, y, z] = cell;
  const out = [];
  for (let c = 0; c < 8; c++) {
    out.push([
      c & 1 ? x + 1 : x,
      c & 2 ? (y + 1) * PLATE + studPlate * PLATE : y * PLATE,
      c & 4 ? z + 1 : z,
    ]);
  }
  return out;
};

/** 一组格在某个视图里的像素 AABB（走 `projectVoxelToView`，不碰规划器内部）。 */
function groupPixelBox(grid, view, cells, studPlate) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const cell of cells) {
    for (const corner of frameCorners(cell, studPlate)) {
      const [px, py] = grid.projectVoxelToView(corner[0], corner[1], corner[2], view, (t) => t);
      if (px < minX) minX = px; if (px > maxX) maxX = px;
      if (py < minY) minY = py; if (py > maxY) maxY = py;
    }
  }
  return { minX, maxX, minY, maxY };
}

/** 递归冻结：纯函数若改动入参，严格模式下会直接抛错。 */
function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

/**
 * 一个候选：把 `cells` 上的普通 1×1 平板（3024）换成 4073，物理标志由夹具声明。
 * 返回 `{ candidate, removed }`：`candidate.model` = base − removed + added（只差声明改动），
 * `removed` 由夹具补进基线模型，好让基线就是「改动前的完整模型」。
 */
function roundCandidate(baseModel, { id, cells, physical = { valid: true, reasons: [] } }) {
  const removedIds = cells.map((_, i) => `${id}-plate-${i}`);
  const addedIds = cells.map((_, i) => `${id}-round-${i}`);
  const removed = cells.map(([x, y, z], i) => P(removedIds[i], '3024', 4, [x, y, z]));
  const added = cells.map(([x, y, z], i) => P(addedIds[i], '4073', 4, [x, y, z]));
  return {
    candidate: {
      id,
      kind: 'round',
      model: modelOf([...baseModel.parts.filter((p) => !removedIds.includes(p.id)), ...added]),
      removedIds,
      addedIds,
      physical,
    },
    removed,
  };
}

const withPlates = (base, plates) => modelOf([...base.parts, ...plates]);

/** 10×10×3 片高的 3020 实心底座（顶面开阔，可放 1×1 平板）。 */
const wideBase = () => {
  const parts = [];
  for (let x = 0; x < 10; x += 2) {
    for (let z = 0; z < 10; z += 2) {
      for (let y = 0; y < 3; y++) parts.push(P(`w-${x}-${y}-${z}`, '3020', 4, [x, y, z]));
    }
  }
  return modelOf(parts);
};
const WIDE_DIMS = Object.freeze({ xStuds: 10, yPlates: 5, zStuds: 10 });

/** 偏心：单个候选贴在模型的一个角上（远离全景中心）。 */
const eccentricFixture = () => {
  const base = wideBase();
  const { candidate, removed } = roundCandidate(base, { id: 'ecc', cells: [[8, 3, 8]] });
  return { base: withPlates(base, removed), candidate, dims: WIDE_DIMS };
};

/** 分散：四个候选分布在模型四角（任何单张窗口都装不进全部四组）。 */
const scatteredFixture = () => {
  const base = wideBase();
  const spots = { s0: [[0, 3, 0]], s1: [[8, 3, 8]], s2: [[0, 3, 8]], s3: [[8, 3, 0]] };
  const made = Object.entries(spots).map(([id, cells]) => roundCandidate(base, { id, cells }));
  return {
    base: withPlates(base, made.flatMap((m) => m.removed)),
    candidates: made.map((m) => m.candidate),
    cells: new Map(made.map((m) => [m.candidate.id, spots[m.candidate.id]])),
    dims: WIDE_DIMS,
  };
};

/** 遮挡：两颗候选，一颗顶面开阔、一颗被 3020 平板整体压住（`roof === false` 时是可见性对照）。 */
const occlusionFixture = (roof = true) => {
  const parts = wideBase().parts.slice();
  if (roof) parts.push(P('roof', '3020', 4, [8, 4, 8])); // 正压在 (8,3,8) 上方
  const base = modelOf(parts);
  const open = roundCandidate(base, { id: 'open', cells: [[0, 3, 0]] });
  const buried = roundCandidate(base, { id: 'buried', cells: [[8, 3, 8]] });
  return {
    base: withPlates(base, [...open.removed, ...buried.removed]),
    candidates: [open.candidate, buried.candidate],
    dims: WIDE_DIMS,
  };
};

/** 判据复核：按 shots 的 coveredIds 与诊断里的 visibleIds 独立重算双机位指标。 */
function recountTwoView(out) {
  const shots = out.shots;
  const dirs = shots.map((s) => dirOf(s.az, s.el));
  const indep = (i, j) => absDot(dirs[i], dirs[j]) <= 0.9;
  const visibleByShot = new Map(out.diagnostics.shots.map((s) => [s.photoId, new Set(s.visibleIds)]));
  const ids = new Set(shots.flatMap((s) => s.coveredIds));
  let twoViewCovered = 0;
  let twoViewVisible = 0;
  let twoViewHighVisible = 0;
  let oneViewCovered = 0;
  for (const id of ids) {
    const inShots = [];
    for (let i = 0; i < shots.length; i++) if (shots[i].coveredIds.includes(id)) inShots.push(i);
    if (!inShots.length) continue;
    oneViewCovered++;
    let pair = false;
    let pairVisible = false;
    let pairHighVisible = false;
    for (let a = 0; a < inShots.length; a++) {
      for (let b = a + 1; b < inShots.length; b++) {
        if (!indep(inShots[a], inShots[b])) continue;
        pair = true;
        const va = visibleByShot.get(shots[inShots[a]].photoId)?.has(id);
        const vb = visibleByShot.get(shots[inShots[b]].photoId)?.has(id);
        if (va && vb) {
          pairVisible = true;
          if (shots[inShots[a]].zoom >= 2 && shots[inShots[b]].zoom >= 2) pairHighVisible = true;
        }
      }
    }
    if (pair) twoViewCovered++;
    if (pairVisible) twoViewVisible++;
    if (pairHighVisible) twoViewHighVisible++;
  }
  return { twoViewCovered, twoViewVisible, twoViewHighVisible, oneViewCovered };
}

// ── 1. 接口形状、三张预算、相机契约 ──────────────────────────────────────────

test('返回恰好三张特写，顺序同输入机位；cam 与 makeRetakeCamera 同向、hw==hh、zoom=全景hw/特写hw', () => {
  const { base, candidate, dims } = eccentricFixture();
  const grid = makeGrid(dims);
  const out = planRoundCloseups({ model: base, catalog: CATALOG, grid, candidates: [candidate], poses: POSES });

  assert.deepEqual(Object.keys(out).sort(), ['diagnostics', 'shots']);
  assert.equal(out.shots.length, 3, '预算始终三张');
  assert.deepEqual(out.shots.map((s) => s.photoId), POSES.map((p) => p.photoId), '顺序与输入机位一致');
  for (let i = 0; i < 3; i++) {
    const shot = out.shots[i];
    assert.deepEqual(Object.keys(shot).sort(), ['az', 'cam', 'coveredIds', 'el', 'photoId', 'size', 'zoom']);
    assert.equal(shot.az, POSES[i].az);
    assert.equal(shot.el, POSES[i].el);
    assert.equal(shot.size, 1280);
    assert.deepEqual(Object.keys(shot.cam).sort(), ['cx', 'cy', 'cz', 'dir', 'hh', 'hw', 'u_axis', 'v_axis']);
    // 方向与全景机位逐分量相同（同一台零滚转正交相机，只是缩视野 + 平移）。
    const panorama = makeRetakeCamera({ dims, az: shot.az, el: shot.el, size: shot.size });
    for (let k = 0; k < 3; k++) {
      assert.ok(Math.abs(shot.cam.dir[k] - panorama.dir[k]) <= 1e-12, '方向必须保持');
      assert.ok(Math.abs(shot.cam.u_axis[k] - panorama.u_axis[k]) <= 1e-12);
      assert.ok(Math.abs(shot.cam.v_axis[k] - panorama.v_axis[k]) <= 1e-12);
    }
    // 正方形取景框：两轴同尺度。
    assert.equal(shot.cam.hw, shot.cam.hh);
    // 倍率只取给定档位，且 zoom 就是全景 hw / 特写 hw。
    assert.ok([1.5, 2, 3, 4].includes(shot.zoom), `倍率必须在给定档位里（收到 ${shot.zoom}）`);
    assert.ok(Math.abs(shot.cam.hw * shot.zoom - panorama.hw) <= 1e-9, 'zoom 必须等于 全景hw/特写hw');
    assert.ok(shot.cam.hw < panorama.hw, '特写必须比全景更窄');
    // 中心只在相机 u/v 平面内平移：平移量与视线严格正交（不沿深度推拉）。
    const offset = [shot.cam.cx - panorama.cx, shot.cam.cy - panorama.cy, shot.cam.cz - panorama.cz];
    const along = offset[0] * panorama.dir[0] + offset[1] * panorama.dir[1] + offset[2] * panorama.dir[2];
    assert.ok(Math.abs(along) <= 1e-9, `中心平移必须只在 u/v 平面（沿视线分量 ${along}）`);
    // u/v 分量能还原同一平移（说明确实用 u_axis / v_axis 表达）。
    const u = offset[0] * panorama.u_axis[0] + offset[1] * panorama.u_axis[1] + offset[2] * panorama.u_axis[2];
    const v = offset[0] * panorama.v_axis[0] + offset[1] * panorama.v_axis[1] + offset[2] * panorama.v_axis[2];
    const reported = out.diagnostics.shots[i].centerOffset;
    assert.ok(Math.abs(u - reported.u) <= 1e-3);
    assert.ok(Math.abs(v - reported.v) <= 1e-3);
  }
  assert.equal(new Set(out.shots.map((s) => s.photoId)).size, 3);
  // 诊断：预测而非支持率、三张预算、倍率档与安全边距都写明。
  assert.equal(out.diagnostics.mode, 'predicted-geometry-only');
  assert.equal(out.diagnostics.readPhotoPixels, false);
  assert.equal(out.diagnostics.usedHistoricalScores, false);
  assert.equal(out.diagnostics.shotCount, 3);
  assert.deepEqual(out.diagnostics.zoomLevels, [1.5, 2, 3, 4]);
  assert.equal(out.diagnostics.constraints.budget, 3);
  assert.equal(out.diagnostics.constraints.capHwEqualsHh, true);
  assert.ok(out.diagnostics.constraints.marginMinPixels >= 1);
  assert.match(out.diagnostics.selection.note, /不是实际照片支持率/);
  assert.ok(out.diagnostics.search.triplesEvaluated > 0);
  assert.deepEqual(out.diagnostics.selection.order, [
    'twoViewVisible', 'twoViewHighVisible', 'twoViewCovered', 'twoViewHigh',
    'oneViewVisible', 'oneViewCovered', 'zoomMilli',
  ]);
  // JSON 可序列化（纯数据，无函数 / 类实例）。
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(out)));
});

test('size 参数被转交；安全边距的像素下限随画幅折算', () => {
  const { base, candidate, dims } = eccentricFixture();
  const out = planRoundCloseups({
    model: base, catalog: CATALOG, grid: makeGrid(dims), candidates: [candidate], poses: POSES, size: 640,
  });
  assert.equal(out.shots.length, 3);
  for (const shot of out.shots) assert.equal(shot.size, 640);
  assert.equal(out.diagnostics.size, 640);
  for (const s of out.diagnostics.shots) assert.ok(s.marginPixels >= 4 - 1e-6, `安全边距必须 ≥ 4px（收到 ${s.marginPixels}）`);
});

// ── 2. 空输入 / 不合格输入：空计划 vs 显式失败 ───────────────────────────────

test('空候选：shots 为空数组，applicable=false 并说明原因（空输入不是错误）', () => {
  const { base, dims } = eccentricFixture();
  const out = planRoundCloseups({ model: base, catalog: CATALOG, grid: makeGrid(dims), candidates: [], poses: POSES });
  assert.deepEqual(out.shots, []);
  assert.equal(out.diagnostics.applicable, false);
  assert.equal(out.diagnostics.reason, 'no-round-candidates');
  assert.deepEqual(out.diagnostics.counts, { input: 0, qualified: 0, skipped: 0 });
  assert.match(out.diagnostics.note, /shots 为空数组/);
  assert.equal(out.diagnostics.posesGiven, 3);
  assert.equal(out.diagnostics.posesValidated, 3);
  assert.equal(out.diagnostics.posesUsed, 0);
});

test('上游无目标：candidates=[] 且 poses=[] （22-A 的 planned 为空）也返回空 shots 和明确不适用原因', () => {
  const { base, dims } = eccentricFixture();
  const noTargetOut = planRoundCloseups({
    model: base, catalog: CATALOG, grid: makeGrid(dims), candidates: [], poses: [],
  });
  assert.deepEqual(noTargetOut.shots, [], '没有目标时不得编造三张');
  assert.equal(noTargetOut.diagnostics.applicable, false);
  assert.equal(noTargetOut.diagnostics.reason, 'no-round-candidates');
  assert.equal(noTargetOut.diagnostics.posesGiven, 0);
  assert.equal(noTargetOut.diagnostics.posesUsed, 0);
  assert.match(noTargetOut.diagnostics.note, /上游 22-A 在没有有效圆板时 planned=\[\]/);
  assert.match(noTargetOut.diagnostics.note, /不是错误而是不适用/);

  // 候选全不合格 + 空机位：同样是不适用，而不是抛错。
  const badCand = roundCandidate(base, {
    id: 'unqualified', cells: [[0, 3, 0]], physical: { valid: false, reasons: ['floating'] },
  });
  const unqualifiedOut = planRoundCloseups({
    model: base, catalog: CATALOG, grid: makeGrid(dims), candidates: [badCand.candidate], poses: [],
  });
  assert.deepEqual(unqualifiedOut.shots, []);
  assert.equal(unqualifiedOut.diagnostics.reason, 'no-qualified-round-candidates');
  assert.equal(unqualifiedOut.diagnostics.counts.skipped, 1);

  // 但有目标时仍然必须恰好三张；机位张数不对仍然显式失败。
  const { candidate } = eccentricFixture();
  const withTarget = { model: base, catalog: CATALOG, grid: makeGrid(dims), candidates: [candidate] };
  assert.throws(() => planRoundCloseups({ ...withTarget, poses: [] }), /invalid-input/);
  assert.throws(() => planRoundCloseups({ ...withTarget, poses: POSES.slice(0, 2) }), /invalid-input/);
  // 没有目标但给了坏机位：也不得静默吞掉。
  assert.throws(
    () => planRoundCloseups({ model: base, catalog: CATALOG, grid: makeGrid(dims), candidates: [], poses: POSES.slice(0, 2) }),
    /invalid-input/,
  );
});

test('候选全部不合格：物理无效 / 非圆板 / 越界都逐条记进 skipped，不伪装成计划', () => {
  const { base, dims } = eccentricFixture();
  const physicallyInvalid = roundCandidate(base, {
    id: 'bad-physical', cells: [[0, 3, 0]], physical: { valid: false, reasons: ['floating'] },
  }).candidate;
  // 「新增件」其实是普通平板（3024），不是圆板 → 目录 kind 不对。
  const notRound = roundCandidate(base, { id: 'bad-kind', cells: [[0, 3, 0]] }).candidate;
  notRound.model = modelOf([...base.parts, P('bad-kind-round-0', '3024', 4, [0, 3, 0])]);
  // 新增圆板的落位越出网格。
  const outOfGrid = roundCandidate(base, { id: 'bad-grid', cells: [[0, 3, 0]] }).candidate;
  outOfGrid.model = modelOf([...base.parts, P('bad-grid-round-0', '4073', 4, [40, 3, 40])]);

  const out = planRoundCloseups({
    model: base, catalog: CATALOG, grid: makeGrid(dims),
    candidates: [physicallyInvalid, notRound, outOfGrid], poses: POSES,
  });
  assert.deepEqual(out.shots, []);
  assert.equal(out.diagnostics.applicable, false);
  assert.equal(out.diagnostics.reason, 'no-qualified-round-candidates');
  assert.equal(out.diagnostics.counts.qualified, 0);
  const reasons = new Map(out.diagnostics.skipped.map((s) => [s.id, s.reason]));
  assert.equal(reasons.get('bad-physical'), 'physical-invalid');
  assert.equal(reasons.get('bad-kind'), 'unsupported-part-kind');
  assert.equal(reasons.get('bad-grid'), 'out-of-grid');
});

test('非法输入显式失败：缺字段 / 机位不是三张 / roll 非零 / 画幅越界 / kind 不对 / id 重复', () => {
  const { base, candidate, dims } = eccentricFixture();
  const grid = makeGrid(dims);
  const ok = { model: base, catalog: CATALOG, grid, candidates: [candidate], poses: POSES };
  const throws = (mutate, pattern) => {
    assert.throws(() => planRoundCloseups({ ...ok, ...mutate }), pattern);
  };
  throws({ model: undefined }, /invalid-input/);
  throws({ model: modelOf([]) }, /invalid-input/);
  throws({ catalog: {} }, /invalid-input/);
  throws({ grid: { xStuds: 0, yPlates: 2, zStuds: 2 } }, /invalid-input/);
  throws({ candidates: null }, /invalid-input/);
  throws({ size: 7 }, /invalid-input/);
  throws({ size: 4097 }, /invalid-input/);
  throws({ poses: POSES.slice(0, 2) }, /invalid-input/);
  throws({ poses: [...POSES, { photoId: 'extra', az: 0, el: 30 }] }, /invalid-input/);
  throws({ poses: [POSES[0], POSES[0], POSES[2]] }, /invalid-input/);
  throws({ poses: [POSES[0], { photoId: 'r', az: 10, el: 30, roll: 15 }, POSES[2]] }, /invalid-input/);
  throws({ poses: [POSES[0], { photoId: 'r', az: NaN, el: 30 }, POSES[2]] }, /invalid-input/);
  throws({ candidates: [{ ...candidate, kind: 'split' }] }, /invalid-input/);
  throws({ candidates: [candidate, candidate] }, /invalid-input/);
  throws({ candidates: [{ ...candidate, id: '' }] }, /invalid-input/);
});

test('removedIds 不在基线里：如实警告（不静默、也不崩掉），那块平板仍留在遮挡里', () => {
  const { base, candidate, dims } = eccentricFixture();
  // 把 removedIds 改成基线里不存在的 id：声明与模型对不上。
  const mismatched = { ...candidate, removedIds: ['ghost-plate'] };
  const out = planRoundCloseups({
    model: base, catalog: CATALOG, grid: makeGrid(dims), candidates: [mismatched], poses: POSES,
  });
  assert.equal(out.shots.length, 3, '声明对不上时仍按几何给出三张，而不是假装成功或崩掉');
  assert.equal(out.diagnostics.warnings.length, 1);
  assert.equal(out.diagnostics.warnings[0].id, 'ecc');
  assert.equal(out.diagnostics.warnings[0].reason, 'removed-id-not-in-model');
  assert.match(out.diagnostics.warnings[0].detail, /ghost-plate/);
  // 每次运行都一致（警告是确定性的）。
  const again = planRoundCloseups({
    model: base, catalog: CATALOG, grid: makeGrid(dims), candidates: [mismatched], poses: POSES,
  });
  assert.deepEqual(again.diagnostics.warnings, out.diagnostics.warnings);
});

// ── 3. 偏心：窗口中心必须跟着候选平移，且整组投影在画幅内 ────────────────────

test('偏心候选：特写窗口平移到新件局部投影中心，整组投影入框且留安全边距', () => {
  const { base, candidate, dims } = eccentricFixture();
  const grid = makeGrid(dims);
  const out = planRoundCloseups({ model: base, catalog: CATALOG, grid, candidates: [candidate], poses: POSES });
  const studPlate = out.diagnostics.constraints.studPlateMargin;
  const cell = [[8, 3, 8]];

  for (let i = 0; i < out.shots.length; i++) {
    const shot = out.shots[i];
    assert.deepEqual(shot.coveredIds, ['ecc'], '唯一的候选必须整组入镜');
    // 全景中心在角上：窗口必须真的平移了。
    const offset = out.diagnostics.shots[i].centerOffset;
    assert.ok(Math.hypot(offset.u, offset.v) > 0.5, `窗口必须朝候选平移（偏移 ${Math.hypot(offset.u, offset.v)}）`);

    // 独立复核 1：候选组投影框中心 ≈ 窗口中心（用全景视图 + projectVoxelToView 反算）。
    const panorama = makeRetakeCamera({ dims, az: shot.az, el: shot.el, size: shot.size });
    const panoramaView = {
      photoId: 'panorama', w: shot.size, h: shot.size, cam: panorama, alignMode: 'ndc', bbox: null,
      uniform: null, distance: null,
    };
    const panoBox = groupPixelBox(grid, panoramaView, cell, studPlate);
    const n = shot.size - 1;
    const uOf = (px) => (((px / n) * 2) - 1) * panorama.hw;
    const vOf = (py) => (1 - ((py / n) * 2)) * panorama.hh;
    const expectedU = (uOf(panoBox.minX) + uOf(panoBox.maxX)) / 2;
    const expectedV = (vOf(panoBox.minY) + vOf(panoBox.maxY)) / 2;
    assert.ok(Math.abs(expectedU - offset.u) <= 0.02, `u 中心应贴合候选投影中心（${expectedU} vs ${offset.u}）`);
    assert.ok(Math.abs(expectedV - offset.v) <= 0.02, `v 中心应贴合候选投影中心（${expectedV} vs ${offset.v}）`);

    // 独立复核 2：整组投影框在特写画幅内且离边缘至少安全边距（像素）。
    const box = groupPixelBox(grid, viewOfShot(shot), cell, studPlate);
    const minMargin = Math.min(box.minX, box.minY, shot.size - 1 - box.maxX, shot.size - 1 - box.maxY);
    assert.ok(minMargin >= 4 - 1e-6, `${shot.photoId} 的边距不足：${minMargin}px`);
  }
  assert.equal(out.diagnostics.selection.values.twoViewVisible, 1);
  assert.equal(out.diagnostics.counts.coveredInAnyShot, 1);
  assert.deepEqual(out.diagnostics.uncoveredTargets, []);
});

// ── 4. 分散：预算始终三张，未覆盖目标如实报告 ────────────────────────────────

test('分散候选：仍只给三张（不是每候选一张），未覆盖的候选逐条报告原因与所需倍率', () => {
  const { base, candidates, dims } = scatteredFixture();
  const out = planRoundCloseups({ model: base, catalog: CATALOG, grid: makeGrid(dims), candidates, poses: POSES });

  assert.equal(out.shots.length, 3, '预算始终三张，不按候选各渲染');
  // 局部窗口装不下全部四组：每张都是严格子集。
  for (const shot of out.shots) {
    assert.ok(shot.coveredIds.length < candidates.length, `${shot.photoId} 不可能装下全部四组`);
    assert.ok(shot.coveredIds.length >= 1, `${shot.photoId} 至少要有一个整组入镜`);
  }
  // 有候选拿不到非共线双观测 ⇒ 必须进未覆盖清单（原因与所需倍率都写明）。
  const rows = new Map(out.diagnostics.coverage.map((c) => [c.id, c]));
  const pairIds = new Set(out.diagnostics.coverage.filter((c) => c.noncollinearPairs > 0).map((c) => c.id));
  assert.ok(pairIds.size < candidates.length, '分散部署下不可能所有候选都拿到非共线双观测');
  assert.deepEqual(
    out.diagnostics.uncoveredTargets.map((u) => u.id).sort(),
    candidates.map((c) => c.id).filter((id) => !pairIds.has(id)).sort(),
    '未覆盖清单必须与「拿不到非共线双观测」互补',
  );
  for (const target of out.diagnostics.uncoveredTargets) {
    assert.ok(['no-noncollinear-pair', 'only-one-shot-covers-group', 'outside-every-selected-window',
      'group-does-not-fit-smallest-zoom'].includes(target.reason), `原因未定义：${target.reason}`);
    assert.ok(target.coveredInShots.length < 2, '拿不到非共线双观测才叫未覆盖');
    assert.ok(target.groupMaxFittingZoom > 0);
    assert.match(target.groupMaxFittingZoomNote, /最多能放大/);
    assert.equal(rows.get(target.id).noncollinearPairs, 0);
  }
  // 视野代价如实报出：倍率只保留 1/zoom² 面积，被丢弃的目标列在 viewCost 里。
  assert.equal(out.diagnostics.viewCost.droppedTargets.length, out.diagnostics.uncoveredTargets.length);
  for (const shot of out.diagnostics.shots) {
    assert.ok(Math.abs(shot.zoomAreaFraction - 1 / (shot.zoom * shot.zoom)) <= 1e-3);
    assert.ok(shot.modelOverlapFraction >= 0 && shot.modelOverlapFraction <= 1);
  }
  // 三张两两非共线（沿用 22-A 机位来源），且都不是整幅全景。
  for (let i = 0; i < 3; i++) {
    for (let j = i + 1; j < 3; j++) {
      const dot = absDot(dirOf(out.shots[i].az, out.shots[i].el), dirOf(out.shots[j].az, out.shots[j].el));
      assert.ok(dot <= 0.9, `机位 ${i}/${j} 共线：|dot|=${dot}`);
    }
    assert.ok(out.shots[i].zoom >= 1.5);
  }
  // 独立复核双机位指标。
  const recount = recountTwoView(out);
  assert.equal(recount.twoViewVisible, out.diagnostics.selection.values.twoViewVisible);
  assert.equal(recount.twoViewHighVisible, out.diagnostics.selection.values.twoViewHighVisible);
  assert.equal(recount.twoViewCovered, out.diagnostics.selection.values.twoViewCovered);
  assert.equal(recount.oneViewCovered, out.diagnostics.selection.values.oneViewCovered);
  assert.equal(out.diagnostics.counts.coveredWithNoncollinearPair, recount.twoViewCovered);
});

// ── 5. 遮挡：完全被盖住的件不被优先，透明未知按实体保守判断 ──────────────────

test('遮挡：被整体压住的候选顶面可见度恒为 0，双观测优先给看得见的候选', () => {
  const blocked = occlusionFixture(true);
  const out = planRoundCloseups({
    model: blocked.base, catalog: CATALOG, grid: makeGrid(blocked.dims),
    candidates: blocked.candidates, poses: POSES,
  });
  const rows = new Map(out.diagnostics.coverage.map((c) => [c.id, c]));
  const open = rows.get('open');
  const buried = rows.get('buried');

  // 开阔的候选：三个机位都看得见顶面；被压住的：一个都看不见（纯几何遮挡，不读像素）。
  assert.deepEqual(open.surface.map((s) => s.enough), [true, true, true]);
  assert.deepEqual(buried.surface.map((s) => s.enough), [false, false, false]);
  for (const s of buried.surface) assert.equal(s.fraction, 0, '被整体盖住的顶面可见度必须是 0');
  for (const s of out.diagnostics.shots) {
    assert.equal(s.visibleIds.includes('buried'), false, `${s.photoId} 不得把被压住的候选记成可见`);
  }
  // 主目标只认「两非共线机位都看得见」⇒ 只有开阔候选达标；被压住的只算「完整入镜」。
  assert.equal(out.diagnostics.selection.values.twoViewVisible, 1);
  assert.equal(out.diagnostics.selection.values.oneViewVisible, 1);
  assert.equal(out.diagnostics.selection.values.twoViewCovered, 2);
  // 被压住的候选虽然完整入镜（两张、非共线），但一张也看不见它：没有任何可见观测。
  assert.deepEqual(buried.visibleInShots, []);
  assert.ok(buried.coveredInShots.length >= 1, '被压住的候选仍有轮廓可测（完整入镜不等于不可测）');
  assert.ok(open.visibleInShots.length >= 2);
  const dirsVisible = open.visibleInShots.map((photoId) => {
    const shot = out.shots.find((s) => s.photoId === photoId);
    return dirOf(shot.az, shot.el);
  });
  assert.ok(absDot(dirsVisible[0], dirsVisible[1]) <= 0.9, '看得见的两次观测必须非共线');
  const openShots = out.shots.filter((s) => s.coveredIds.includes('open')).length;
  assert.ok(openShots >= 2, `看得见的候选必须拿到 ≥2 张（收到 ${openShots}）`);

  // 对照（差异测试）：把压住它的平板拿掉，同一个候选立刻变成「可见双观测」，
  // 说明可见性判据确实在驱动目标值（不是恒真 / 恒假的装饰字段）。
  const clear = occlusionFixture(false);
  const clearOut = planRoundCloseups({
    model: clear.base, catalog: CATALOG, grid: makeGrid(clear.dims),
    candidates: clear.candidates, poses: POSES,
  });
  assert.equal(clearOut.diagnostics.selection.values.twoViewVisible, 2);
  assert.equal(clearOut.diagnostics.selection.values.oneViewVisible, 2);
  const clearRows = new Map(clearOut.diagnostics.coverage.map((c) => [c.id, c]));
  assert.deepEqual(clearRows.get('buried').surface.map((s) => s.fraction), [1, 1, 1]);
  assert.ok(clearOut.diagnostics.selection.values.twoViewVisible
    > out.diagnostics.selection.values.twoViewVisible, '遮挡必须让目标值变差');
});

// ── 6. 投影入框：coveredIds 与投影框严格互补（部分入镜不算整组）───────────────

test('投影入框：coveredIds 恰是整组都在画幅内且留边距的候选，其余一律不算（双向核对）', () => {
  const { base, candidates, cells, dims } = scatteredFixture();
  const grid = makeGrid(dims);
  const out = planRoundCloseups({ model: base, catalog: CATALOG, grid, candidates, poses: POSES });
  const studPlate = out.diagnostics.constraints.studPlateMargin;
  const MARGIN = 4;

  for (const shot of out.shots) {
    const view = viewOfShot(shot);
    for (const [id, groupCells] of cells) {
      const box = groupPixelBox(grid, view, groupCells, studPlate);
      const fullyIn = box.minX >= MARGIN - 1e-6 && box.minY >= MARGIN - 1e-6
        && box.maxX <= shot.size - 1 - MARGIN + 1e-6 && box.maxY <= shot.size - 1 - MARGIN + 1e-6;
      const listed = shot.coveredIds.includes(id);
      assert.equal(listed, fullyIn, `${shot.photoId} 上 ${id} 的入框判定必须与独立投影一致`);
    }
    // coveredIds 保持候选输入顺序。
    const order = candidates.map((c) => c.id);
    const positions = shot.coveredIds.map((id) => order.indexOf(id));
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b), 'coveredIds 必须按输入顺序');
  }
  // 窗口真的在切：同一候选在一张里入镜、在另一张里不入镜。
  const coveredSets = out.shots.map((s) => new Set(s.coveredIds));
  const clipped = candidates.some((c) => coveredSets.some((s) => s.has(c.id))
    && coveredSets.some((s) => !s.has(c.id)));
  assert.ok(clipped, '分散夹具里必须真的出现「某张入镜、另一张不入镜」的候选');
});

// ── 7. 非共线约束 ───────────────────────────────────────────────────────────

test('非共线约束：三张近似同向时没有任何候选算「两非共线观测」，但单机位覆盖仍然报出', () => {
  const { base, candidate, dims } = eccentricFixture();
  const nearCollinear = [
    { photoId: 'n1', az: 0, el: 30 },
    { photoId: 'n2', az: 5, el: 30 },
    { photoId: 'n3', az: 10, el: 30 },
  ];
  const out = planRoundCloseups({
    model: base, catalog: CATALOG, grid: makeGrid(dims), candidates: [candidate], poses: nearCollinear,
  });
  assert.equal(out.shots.length, 3);
  const values = out.diagnostics.selection.values;
  assert.equal(values.twoViewCovered, 0, '近似同向的三张不得算作两非共线观测');
  assert.equal(values.twoViewVisible, 0);
  assert.equal(values.twoViewHigh, 0);
  assert.equal(values.oneViewCovered, 1, '单机位覆盖照常统计');
  assert.equal(values.oneViewVisible, 1);
  // 机位对全部被判共线，且 absDot 与独立计算一致。
  for (const pair of out.diagnostics.poseIndependence.absDots) {
    assert.equal(pair.noncollinear, false);
    assert.ok(pair.absDot > 0.9);
    const [a, b] = pair.pair.map((id) => nearCollinear.find((p) => p.photoId === id));
    assert.ok(Math.abs(absDot(dirOf(a.az, a.el), dirOf(b.az, b.el)) - pair.absDot) <= 1e-3);
  }
  // 该候选因此被列入未覆盖清单（拿不到非共线双观测），但单机位措辞必须如实。
  assert.equal(out.diagnostics.uncoveredTargets.length, 1);
  assert.equal(out.diagnostics.uncoveredTargets[0].reason, 'no-noncollinear-pair');
  assert.equal(out.diagnostics.uncoveredTargets[0].coveredInShots.length, 3);
});

// ── 8. 确定性、入参不变、与候选 id 名称无关 ──────────────────────────────────

test('确定性：重复调用一致，冻结入参不被修改，改候选 id 不影响相机', () => {
  const { base, candidates, dims } = occlusionFixture(true);
  const input = deepFreeze({
    model: base,
    catalog: CATALOG,
    grid: makeGrid(dims),
    candidates,
    poses: POSES.map((p) => ({ ...p })),
  });
  const snapshot = JSON.stringify(input);
  const first = planRoundCloseups(input);
  const second = planRoundCloseups(input);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(input), snapshot, '规划器不得修改入参');

  // 同一几何、换名字（基线模型也要一起换）：相机（中心 / 半幅 / 方向 / 倍率）必须逐个相同。
  const renamedBase = modelOf(base.parts.map((p) => ({ ...p, id: `zz-${p.id}` })));
  const renamed = candidates.map((c) => ({
    ...c,
    id: `zz-${c.id}`,
    addedIds: c.addedIds.map((id) => `zz-${id}`),
    removedIds: c.removedIds.map((id) => `zz-${id}`),
    model: modelOf(c.model.parts.map((p) => ({ ...p, id: `zz-${p.id}` }))),
  }));
  const renamedOut = planRoundCloseups({
    model: renamedBase, catalog: CATALOG, grid: makeGrid(dims), candidates: renamed, poses: POSES,
  });
  assert.deepEqual(renamedOut.diagnostics.warnings, [], '改名后 removedIds 必须仍能在基线里找到');
  assert.equal(renamedOut.shots.length, first.shots.length);
  for (let i = 0; i < first.shots.length; i++) {
    assert.deepEqual(renamedOut.shots[i].cam, first.shots[i].cam);
    assert.equal(renamedOut.shots[i].zoom, first.shots[i].zoom);
    assert.equal(renamedOut.shots[i].photoId, first.shots[i].photoId);
  }
  assert.deepEqual(renamedOut.diagnostics.selection.values, first.diagnostics.selection.values);
});

// ── 9. 与 22-A 的真实接口串联 ───────────────────────────────────────────────

test('串联 22-A：planRoundRetakes().planned 直接作为 poses（同一批三方向、顺序不变）', () => {
  const { base, candidate, dims } = eccentricFixture();
  const grid = makeGrid(dims);
  const plan = planRoundRetakes({ model: base, catalog: CATALOG, grid, candidates: [candidate] });
  assert.equal(plan.planned.length, 3);
  const out = planRoundCloseups({
    model: base, catalog: CATALOG, grid, candidates: [candidate], poses: plan.planned,
  });
  assert.deepEqual(out.shots.map((s) => s.photoId), plan.planned.map((p) => p.photoId));
  assert.deepEqual(out.shots.map((s) => s.az), plan.planned.map((p) => p.az));
  assert.deepEqual(out.shots.map((s) => s.el), plan.planned.map((p) => p.el));
  assert.deepEqual(out.diagnostics.poses, plan.planned.map((p) => ({ photoId: p.photoId, az: p.az, el: p.el })));
  assert.equal(out.shots.every((s) => s.coveredIds.includes('ecc')), true);
});

// ── 10. 退化保险：装不进最小倍率时仍给三张，但如实说没覆盖 ────────────────────

test('特写装不下（整组跨度超过最小倍率）时仍给三张，整组只有部分入镜也记为未覆盖', () => {
  const parts = [];
  for (let x = 0; x < 6; x += 2) {
    for (let z = 0; z < 6; z += 2) {
      for (let y = 0; y < 3; y++) parts.push(P(`h-${x}-${y}-${z}`, '3020', 4, [x, y, z]));
    }
  }
  const base = modelOf(parts);
  const wideCells = [[0, 3, 0], [1, 3, 0], [2, 3, 0], [3, 3, 0], [4, 3, 0], [5, 3, 0], [0, 3, 5], [5, 3, 5]];
  const made = roundCandidate(base, { id: 'wide', cells: wideCells });
  const baseline = withPlates(base, made.removed);
  const dims = { xStuds: 6, yPlates: 5, zStuds: 6 };
  const grid = makeGrid(dims);
  const out = planRoundCloseups({
    model: baseline, catalog: CATALOG, grid, candidates: [made.candidate], poses: POSES,
  });

  assert.equal(out.shots.length, 3, '预算始终三张');
  for (const shot of out.shots) {
    assert.deepEqual(shot.coveredIds, [], '装不下的整组不算入镜');
    assert.equal(shot.zoom, 1.5, '退化保险取最小倍率');
  }
  assert.equal(out.diagnostics.uncoveredTargets.length, 1);
  assert.equal(out.diagnostics.uncoveredTargets[0].reason, 'group-does-not-fit-smallest-zoom');
  assert.equal(out.diagnostics.shots.every((s) => s.windowFallback === true), true);
  assert.deepEqual(out.diagnostics.selection.values, {
    twoViewVisible: 0, twoViewHighVisible: 0, twoViewCovered: 0, twoViewHigh: 0,
    oneViewVisible: 0, oneViewCovered: 0, zoomMilli: 4500,
  });
  // 「部分入镜不计整组」：这组确实有像素在画幅里，但整组出框 ⇒ 不得记入 coveredIds。
  const studPlate = out.diagnostics.constraints.studPlateMargin;
  const box = groupPixelBox(grid, viewOfShot(out.shots[0]), wideCells, studPlate);
  const partiallyIn = box.minX < out.shots[0].size && box.maxX > 0
    && box.minY < out.shots[0].size && box.maxY > 0;
  const fullyOut = box.maxX < 0 || box.minX > out.shots[0].size
    || box.maxY < 0 || box.minY > out.shots[0].size;
  assert.ok(partiallyIn && !fullyOut, '这组必须真的「部分入镜」（否则这条断言没意义）');
});
