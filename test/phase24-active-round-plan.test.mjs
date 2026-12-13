// Phase 24-A：联合搜索「方向 × 中心 × 倍率」的圆板主动特写规划的接口 / 判据 / 负例测试。
//
// 诚实声明：
//  · 目录与零件几何是**真实**的（`test/helpers/structure-fixture.mjs` 的 CATALOG，真实 `partBoxes`
//    多盒、真实 4073 圆板条目 `kind:'round'`），模型落位与 `physical` 标志由本文件构造 ——
//    `physical.valid` 是夹具**声明**的，24-A 只按契约读它，不做物理复验（那是 21-C/21-D 的职责）。
//  · 本文件**没有任何照片**：规划器不读像素。`projectVoxelToView` 按 `src/core/visual-hull.js`
//    的 `alignMode:'ndc'` 分支独立实现一份，只用来**独立复核**规划器给出的相机确实把整组候选
//    投进了画幅并留出安全边距。因此这里的「完整入镜 / 有信息」都只是**几何预测**。
//  · 判据复核（`recountCriteria`、`arbitratePart`）都是测试内独立实现，不复用规划器代码。
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeRetakeCamera } from '../tools/retake-visibility.mjs';
import { retakePoses } from '../tools/retake-planner.mjs';
import { planActiveRoundShots } from '../tools/active-round-plan.mjs';
import { validateCloseupPlan } from '../tools/eval-round-closeups.mjs';
import { CATALOG } from './helpers/structure-fixture.mjs';

// ── 夹具工具 ────────────────────────────────────────────────────────────────

const PLATE = 0.4;
const SIZE = 1280;
const P = (id, part, color, at, rot = 0) => ({ id, part, color, at: [...at], rot });
const modelOf = (parts) => ({ format: 'brickbuild', parts });
const deg = (v) => (v * Math.PI) / 180;
const dirOf = (az, el) => [
  Math.sin(deg(az)) * Math.cos(deg(el)),
  Math.sin(deg(el)),
  Math.cos(deg(az)) * Math.cos(deg(el)),
];
const absDot = (a, b) => Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);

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

const makeGrid = (dims, colorViews = []) => ({
  ...dims,
  colorViews,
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
const frameCorners = (cell, studPlate = 0.6) => {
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
function groupPixelBox(grid, view, cells) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const cell of cells) {
    for (const corner of frameCorners(cell)) {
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
 * 返回 `{ candidate, removed }`：`candidate.model` = base − removed + added。
 */
function roundCandidate(baseModel, { id, cells, physical = { valid: true, reasons: [] }, rot = 0 }) {
  const removedIds = cells.map((_, i) => `${id}-plate-${i}`);
  const addedIds = cells.map((_, i) => `${id}-round-${i}`);
  const removed = cells.map(([x, y, z], i) => P(removedIds[i], '3024', 4, [x, y, z], rot));
  const added = cells.map(([x, y, z], i) => P(addedIds[i], '4073', 4, [x, y, z], rot));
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
  return { base: withPlates(base, removed), candidate, candidates: [candidate], dims: WIDE_DIMS };
};

/** 分散：四个候选分布在模型四角（任何单张最小倍率窗口都装不进全部四组）。 */
const scatteredFixture = () => {
  const base = wideBase();
  const spots = { s0: [[0, 3, 0]], s1: [[8, 3, 8]], s2: [[0, 3, 8]], s3: [[8, 3, 0]] };
  const made = Object.entries(spots).map(([id, cells]) => roundCandidate(base, { id, cells }));
  return {
    base: withPlates(base, made.flatMap((m) => m.removed)),
    candidates: made.map((m) => m.candidate),
    spots,
    dims: WIDE_DIMS,
  };
};

/** 遮挡：一颗顶面开阔、一颗被 3020 平板整体压住。 */
const occlusionFixture = () => {
  const parts = wideBase().parts.slice();
  parts.push(P('roof', '3020', 4, [8, 4, 8])); // 正压在 (8,3,8) 上方
  const base = modelOf(parts);
  const open = roundCandidate(base, { id: 'open', cells: [[0, 3, 0]] });
  const buried = roundCandidate(base, { id: 'buried', cells: [[8, 3, 8]] });
  return {
    base: withPlates(base, [...open.removed, ...buried.removed]),
    candidates: [open.candidate, buried.candidate],
    dims: { xStuds: 10, yPlates: 6, zStuds: 10 },
  };
};

/** 判据复核：按 diagnostics.shots 的 coveredIds / informativeIds / allPartsIds 独立重算。 */
function recountCriteria(out) {
  const shots = out.diagnostics.shots;
  const dirs = out.shots.map((s) => dirOf(s.az, s.el));
  const indep = (i, j) => absDot(dirs[i], dirs[j]) <= 0.9;
  const sets = shots.map((s) => ({
    cov: new Set(s.coveredIds),
    info: new Set(s.informativeIds),
    all: new Set(s.allPartsIds),
  }));
  const ids = new Set(shots.flatMap((s) => s.coveredIds));
  const acc = {
    twoViewAllParts: 0, twoViewTarget: 0, twoViewCovered: 0,
    oneViewAllParts: 0, oneViewTarget: 0, oneViewCovered: 0,
  };
  for (const id of ids) {
    const cov = [0, 1, 2].filter((i) => sets[i].cov.has(id));
    const info = [0, 1, 2].filter((i) => sets[i].info.has(id));
    const all = [0, 1, 2].filter((i) => sets[i].all.has(id));
    if (cov.length) acc.oneViewCovered++;
    if (info.length) acc.oneViewTarget++;
    if (all.length) acc.oneViewAllParts++;
    const hasPair = (arr) => {
      for (let a = 0; a < arr.length; a++) {
        for (let b = a + 1; b < arr.length; b++) if (indep(arr[a], arr[b])) return true;
      }
      return false;
    };
    if (hasPair(cov)) acc.twoViewCovered++;
    if (hasPair(info)) acc.twoViewTarget++;
    if (hasPair(all)) acc.twoViewAllParts++;
  }
  return acc;
}

/**
 * 逐件「有信息」仲裁的独立复算：只用 diagnostics 报出的几何量
 * （可见比例 / 圆盘投影短轴 / 可归因角隙的投影宽度），阈值按 24-A 的公开口径。
 */
function arbitratePart(similar, { minFrac = 0.25, minSamples = 3, minDiamPx = 10, minGapPx = 4.5, minCorners = 2 } = {}) {
  const topOk = similar.visibleSamples >= minSamples
    && similar.visibleFraction >= minFrac
    && similar.topMinDiameterPx >= minDiamPx - 1e-6;
  const arcCorners = similar.gapWidthsPx.filter((w) => w >= minGapPx - 1e-6).length;
  const arcOk = arcCorners >= minCorners;
  return { topOk, arcOk, informative: topOk || arcOk, arcCorners };
}

const plan = (args) => planActiveRoundShots({ size: SIZE, ...args });

// ── 1. 接口形状 / 三张预算 / 相机契约 ────────────────────────────────────────

test('返回恰好三张独立 1280 特写：方向来自 makeRetakeCamera、hw==hh、只在 u/v 平移、zoom>1', () => {
  const { base, candidates, dims } = eccentricFixture();
  const grid = makeGrid(dims);
  const out = plan({ model: base, catalog: CATALOG, grid, candidates });

  assert.deepEqual(Object.keys(out).sort(), ['diagnostics', 'shots']);
  assert.equal(out.shots.length, 3, '预算始终三张');
  assert.equal(new Set(out.shots.map((s) => s.photoId)).size, 3, '三张 photoId 必须互不相同');
  const dirs = out.shots.map((s) => dirOf(s.az, s.el));
  for (let a = 0; a < 3; a++) {
    for (let b = a + 1; b < 3; b++) {
      assert.ok(absDot(dirs[a], dirs[b]) <= 0.9 + 1e-9,
        `三张必须两两非共线（|dot|=${absDot(dirs[a], dirs[b])}）`);
    }
  }
  for (const shot of out.shots) {
    assert.deepEqual(Object.keys(shot).sort(), ['az', 'cam', 'coveredIds', 'el', 'photoId', 'size', 'zoom']);
    assert.equal(shot.size, SIZE, '固定预算 1280 真特写');
    assert.deepEqual(Object.keys(shot.cam).sort(),
      ['cx', 'cy', 'cz', 'dir', 'hh', 'hw', 'u_axis', 'v_axis']);
    const nominal = makeRetakeCamera({ dims, az: shot.az, el: shot.el, size: shot.size });
    for (let k = 0; k < 3; k++) {
      assert.ok(Math.abs(shot.cam.dir[k] - nominal.dir[k]) <= 1e-12, '方向必须与 az/el 的名义相机一致');
      assert.ok(Math.abs(shot.cam.u_axis[k] - nominal.u_axis[k]) <= 1e-12);
      assert.ok(Math.abs(shot.cam.v_axis[k] - nominal.v_axis[k]) <= 1e-12);
    }
    assert.ok(Math.abs(shot.cam.hw - shot.cam.hh) <= 1e-12, '正方形画幅 hw == hh');
    assert.ok(shot.zoom > 1 + 1e-9, `必须是 >1 倍的真特写（收到 ${shot.zoom}）`);
    assert.ok(Math.abs(shot.cam.hw * shot.zoom - nominal.hw) <= 1e-9, 'zoom 必须等于 全景 hw / 特写 hw');
    const offset = [shot.cam.cx - nominal.cx, shot.cam.cy - nominal.cy, shot.cam.cz - nominal.cz];
    const along = offset[0] * shot.cam.dir[0] + offset[1] * shot.cam.dir[1] + offset[2] * shot.cam.dir[2];
    assert.ok(Math.abs(along) <= 1e-9, `中心平移必须只在 u/v 平面（沿视线分量 ${along}）`);
    assert.ok(Array.isArray(shot.coveredIds));
    assert.equal(new Set(shot.coveredIds).size, shot.coveredIds.length);
  }
  // 方向必须取自 retakePoses() 的 72 个标准方向（不另造机位）。
  const standard = new Set(retakePoses().map((p) => `${p.az}/${p.el}`));
  for (const shot of out.shots) assert.ok(standard.has(`${shot.az}/${shot.el}`), '方向必须来自 retakePoses()');
  // 诊断口径：预测而非支持率。
  assert.equal(out.diagnostics.mode, 'predicted-geometry-only');
  assert.equal(out.diagnostics.readPhotoPixels, false);
  assert.equal(out.diagnostics.usedHistoricalScores, false);
  assert.equal(out.diagnostics.usedReferences, false);
  assert.equal(out.diagnostics.shotCount, 3);
  assert.equal(out.diagnostics.constraints.budget, 3);
  assert.deepEqual(out.diagnostics.zoomLevels, [1.5, 2, 3, 4]);
  assert.ok(out.diagnostics.constraints.marginMinPixels >= 4);
  assert.ok(out.diagnostics.constraints.studPlateMargin > 0, '必须声明凸点余量');
  assert.match(out.diagnostics.selection.note, /不是实际照片支持率/);
  assert.match(out.diagnostics.search.note, /不保证全局最优/);
  assert.ok(out.diagnostics.search.triplesEvaluated > 0);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(out)), '必须可 JSON 序列化');
});

test('不固定沿用 22-A 的方向：方向随几何变化，且不一定落在 (45,30)/(165,30)/(285,30)', () => {
  const { base, candidates, dims } = eccentricFixture();
  const out = plan({ model: base, catalog: CATALOG, grid: makeGrid(dims), candidates });
  // 避开固定三张也不能强制：这里只要求「不是被硬编码的那三张」，并且方向集合随夹具改变。
  const fixed = `${45}/30|${165}/30|${285}/30`;
  const got = out.shots.map((s) => `${s.az}/${s.el}`).join('|');
  assert.notEqual(got, fixed, `不得固定沿用 22-A 的三张方向（收到 ${got}）`);
  // 另一份几何（更矮更窄的模型）应当给出不同的方向组合 —— 说明方向真的是被搜出来的。
  const other = occlusionFixture();
  const out2 = plan({ model: other.base, catalog: CATALOG, grid: makeGrid(other.dims), candidates: other.candidates });
  const got2 = out2.shots.map((s) => `${s.az}/${s.el}`).join('|');
  assert.notEqual(got, got2, '不同几何应给出不同的机位组合');
});

// ── 2. 同向原图排除 + 23-E 兼容 ─────────────────────────────────────────────

test('同向原图排除：与原图方向 |dot|>0.9 的方向不进计划，photoId 也不撞原视角', () => {
  const { base, candidates, dims } = eccentricFixture();
  const originalCam = makeRetakeCamera({ dims, az: 45, el: 30, size: 320 });
  const originalDir = dirOf(45, 30);
  const grid = makeGrid(dims, [{
    photoId: 'orig-45-30', w: 320, h: 320, cam: originalCam,
    mask: new Uint8Array(320 * 320), colorImg: new Uint8Array(3 * 320 * 320),
  }]);
  const out = plan({ model: base, catalog: CATALOG, grid, candidates });
  assert.equal(out.shots.length, 3);
  assert.ok(out.diagnostics.excludedDirectionCount > 0, '必须有被排除的同向方向');
  assert.ok(out.diagnostics.excludedDirections.every((e) => e.reason === 'collinear-with-original-view'));
  assert.ok(out.diagnostics.excludedDirections.some((e) => e.originalPhotoId === 'orig-45-30'));
  for (const shot of out.shots) {
    assert.ok(absDot(dirOf(shot.az, shot.el), originalDir) <= 0.9 + 1e-9,
      `${shot.photoId} 与同向原图的 |dot| 必须 <= 0.9`);
    assert.notEqual(shot.photoId, 'orig-45-30');
  }
  assert.equal(out.diagnostics.originalViews.count, 1);
  // 72 个方向 − 被排除的 = 可用方向。
  assert.equal(out.diagnostics.search.directionsAvailable + out.diagnostics.excludedDirectionCount, 72);
});

test('与 23-E validateCloseupPlan 兼容（名义宽度/特写宽度、u/v 平移、>1 倍、photoId 不撞原图）', () => {
  const { base, candidates, dims } = eccentricFixture();
  const originalCam = makeRetakeCamera({ dims, az: 0, el: 15, size: 320 });
  const grid = makeGrid(dims, [{
    photoId: 'orig-0-15', w: 320, h: 320, cam: originalCam,
    mask: new Uint8Array(320 * 320), colorImg: new Uint8Array(3 * 320 * 320),
  }]);
  const out = plan({ model: base, catalog: CATALOG, grid, candidates });
  const poses = out.shots.map((s) => ({ photoId: s.photoId, az: s.az, el: s.el }));
  const validated = validateCloseupPlan(out, {
    grid, poses, size: SIZE, candidates,
    nominalCamera: ({ az, el, size }) => makeRetakeCamera({ dims, az, el, size }),
    context: 'phase24-a',
  });
  assert.equal(validated.shots.length, 3);
  for (let i = 0; i < 3; i++) {
    assert.equal(validated.shots[i].photoId, out.shots[i].photoId);
    assert.ok(Math.abs(validated.shots[i].zoom - out.shots[i].zoom) <= 1e-6);
  }
});

// ── 3. 空输入 / 不合格输入 ──────────────────────────────────────────────────

test('空候选：shots=[]、applicable=false 并说明原因（空输入不是错误）', () => {
  const { base, dims } = eccentricFixture();
  const out = plan({ model: base, catalog: CATALOG, grid: makeGrid(dims), candidates: [] });
  assert.deepEqual(out.shots, []);
  assert.equal(out.diagnostics.applicable, false);
  assert.equal(out.diagnostics.reason, 'no-round-candidates');
  assert.deepEqual(out.diagnostics.counts, { input: 0, qualified: 0, skipped: 0 });
  assert.match(out.diagnostics.note, /shots 为空数组/);
});

test('候选全不合格：物理无效 / 非圆板 / 越界 / 非 90° 旋转都逐条记 skipped，不伪装成计划', () => {
  const { base, dims } = eccentricFixture();
  const grid = makeGrid(dims);
  const dead = roundCandidate(base, { id: 'phys', cells: [[0, 3, 0]], physical: { valid: false, reasons: ['floating'] } });
  const out = plan({
    model: withPlates(base, dead.removed), catalog: CATALOG, grid, candidates: [dead.candidate],
  });
  assert.deepEqual(out.shots, []);
  assert.equal(out.diagnostics.applicable, false);
  assert.equal(out.diagnostics.reason, 'no-qualified-round-candidates');
  assert.deepEqual(out.diagnostics.skipped.map((s) => [s.id, s.reason]), [['phys', 'physical-invalid']]);
  assert.match(out.diagnostics.skipped[0].detail, /floating/);

  // 改候选：新增件不是圆板（3024 平板）/ 越出网格 / 非 90° 旋转。
  const notRound = {
    id: 'not-round', kind: 'round', removedIds: ['w-0-2-0'], addedIds: ['x'],
    model: modelOf([...base.parts.filter((p) => p.id !== 'w-0-2-0'), P('x', '3024', 4, [0, 3, 0])]),
    physical: { valid: true, reasons: [] },
  };
  const outside = roundCandidate(base, { id: 'out', cells: [[10, 3, 10]] });
  const tilted = roundCandidate(base, { id: 'tilt', cells: [[2, 3, 2]], rot: 45 });
  const out2 = plan({
    model: withPlates(base, [...outside.removed, ...tilted.removed]),
    catalog: CATALOG, grid, candidates: [notRound, outside.candidate, tilted.candidate],
  });
  assert.deepEqual(out2.shots, []);
  const reasons = new Map(out2.diagnostics.skipped.map((s) => [s.id, s.reason]));
  assert.equal(reasons.get('not-round'), 'unsupported-part-kind');
  assert.equal(reasons.get('out'), 'out-of-grid');
  assert.equal(reasons.get('tilt'), 'invalid-geometry');
});

test('非法输入显式失败（带 code），绝不用空计划伪装', () => {
  const { base, candidates, dims } = eccentricFixture();
  const grid = makeGrid(dims);
  const codeOf = (fn) => {
    try { fn(); } catch (err) { return err.code; }
    return 'no-throw';
  };
  assert.equal(codeOf(() => planActiveRoundShots({ catalog: CATALOG, grid, candidates })), 'invalid-input');
  assert.equal(codeOf(() => planActiveRoundShots({ model: base, grid, candidates })), 'invalid-input');
  assert.equal(codeOf(() => planActiveRoundShots({ model: base, catalog: CATALOG, candidates })), 'invalid-input');
  assert.equal(codeOf(() => planActiveRoundShots({
    model: base, catalog: CATALOG, grid: { xStuds: 0, yPlates: 5, zStuds: 5 }, candidates,
  })), 'invalid-input');
  assert.equal(codeOf(() => planActiveRoundShots({ model: base, catalog: CATALOG, grid, candidates: null })), 'invalid-input');
  assert.equal(codeOf(() => plan({ model: base, catalog: CATALOG, grid, candidates, size: 4 })), 'invalid-input');
  assert.equal(codeOf(() => planActiveRoundShots({
    model: base, catalog: CATALOG, grid, candidates: [{ ...candidates[0], kind: 'split' }],
  })), 'invalid-input');
  assert.equal(codeOf(() => planActiveRoundShots({
    model: base, catalog: CATALOG, grid, candidates: [candidates[0], { ...candidates[0] }],
  })), 'invalid-input', '候选 id 重复必须显式失败');
  const many = Array.from({ length: 65 }, (_, i) => ({ ...candidates[0], id: `c${i}` }));
  assert.equal(codeOf(() => planActiveRoundShots({
    model: base, catalog: CATALOG, grid, candidates: many,
  })), 'budget-exceeded', '候选数超过 64 必须显式失败');
});

// ── 4. 遮挡 / 分散 / 旋转 / 边界 ────────────────────────────────────────────

test('遮挡：被整块压住的候选即使整组入框也「无信息」，看得见的那颗才拿双视角', () => {
  const { base, candidates, dims } = occlusionFixture();
  const out = plan({ model: base, catalog: CATALOG, grid: makeGrid(dims), candidates });
  assert.equal(out.shots.length, 3);
  const rows = new Map(out.diagnostics.targets.map((t) => [t.id, t]));
  const buried = rows.get('buried');
  const open = rows.get('open');
  assert.equal(buried.shotCount > 0, true, '被压住的整组仍可能入框（coveredIds ≠ 证据）');
  assert.deepEqual(buried.predicted.informativeIn, [], '被屋顶压住的圆板顶面可见度为 0，不得算有信息');
  assert.ok(open.predicted.informativeIn.length >= 2, '开阔的那颗应在至少两张里都有信息');
  assert.ok(out.diagnostics.counts.twoViewAllParts >= 1);
  // 逐件复核：被压住那组的每一张特写里 top 可见比例恒为 0。
  for (const part of buried.predicted.parts) {
    for (const s of part.perShot) {
      assert.equal(s.similar.visibleFraction, 0, '顶面被整块压住时可见比例必须为 0');
      assert.equal(s.informative, false);
    }
  }
});

test('分散：四个角落候选仍只给三张，逐目标报「至少两张/一张/无」与原因', () => {
  const { base, candidates, dims, spots } = scatteredFixture();
  const out = plan({ model: base, catalog: CATALOG, grid: makeGrid(dims), candidates });
  assert.equal(out.shots.length, 3, '不是每候选一张');
  const rows = out.diagnostics.targets;
  assert.equal(rows.length, 4);
  const allowed = new Set([
    'covered-in-two-or-more', 'two-shots-but-collinear', 'only-one-shot-covers-group',
    'outside-selected-windows', 'group-does-not-fit-smallest-zoom',
  ]);
  let two = 0;
  let one = 0;
  let none = 0;
  for (const row of rows) {
    assert.ok(allowed.has(row.reason), `未知原因 ${row.reason}`);
    assert.equal(row.shotCount, row.predicted.coveredIn.length, '预测与实际入框计数必须一致');
    assert.ok(row.reasonNote.length > 0, '每个原因都要有可读解释');
    if (row.shotCount >= 2) two++; else if (row.shotCount === 1) one++; else none++;
  }
  assert.deepEqual(
    [out.diagnostics.counts.targetsCoveredTwiceOrMore, out.diagnostics.counts.targetsCoveredOnce,
      out.diagnostics.counts.targetsCoveredNone],
    [two, one, none],
  );
  // 分散目标 → 三张方向必须分散（两两 |dot| 明显小于 1），且至少覆盖到两个不同的目标。
  const dirs = out.shots.map((s) => dirOf(s.az, s.el));
  for (let a = 0; a < 3; a++) {
    for (let b = a + 1; b < 3; b++) assert.ok(absDot(dirs[a], dirs[b]) <= 0.9 + 1e-9);
  }
  assert.ok(out.diagnostics.selection.values.spreadMin > 0, '必须报出两两最小角差（分散度）');
  const coveredIds = new Set(out.shots.flatMap((s) => s.coveredIds));
  assert.ok(coveredIds.size >= 2, `至少要覆盖两个角落（实际 ${[...coveredIds]}）`);
  assert.ok(out.diagnostics.search.windowsPerDirection.some((w) => w >= 1));
  assert.ok(out.diagnostics.search.picksEvaluated > 0);
  // 未被覆盖的目标（若有）必须写明原因，且不许伪造。
  for (const row of rows.filter((r) => r.shotCount === 0)) {
    assert.ok(['outside-selected-windows', 'group-does-not-fit-smallest-zoom'].includes(row.reason));
  }
  // 目标落位与输入一致（不按 id 特化）。
  for (const row of rows) {
    assert.deepEqual(row.cells.map((c) => c.at), spots[row.id]);
  }
});

test('旋转：90° 整数倍的旋转照常识别，非 90° 倍数显式跳过', () => {
  const base = wideBase();
  const rotated = roundCandidate(base, { id: 'rot90', cells: [[4, 3, 4]], rot: 90 });
  const model = withPlates(base, rotated.removed);
  const out = plan({ model, catalog: CATALOG, grid: makeGrid(WIDE_DIMS), candidates: [rotated.candidate] });
  assert.equal(out.diagnostics.counts.qualified, 1, 'rot=90 的 1×1 圆板替换必须被识别');
  assert.equal(out.shots.length, 3);
  assert.ok(out.diagnostics.targets[0].predicted.coveredIn.length >= 1);
  // 旋转只影响平板落位，不影响相机是否合法。
  for (const shot of out.shots) assert.ok(shot.zoom > 1 + 1e-9);
});

test('边界：格子贴网格边缘仍可规划；整组跨度超过最小倍率时如实报未覆盖但仍给三张', () => {
  // 边缘格：x=0 / z=0 / 顶格
  const base = wideBase();
  const corner = roundCandidate(base, { id: 'corner', cells: [[0, 3, 0], [9, 3, 9]] });
  const out = plan({
    model: withPlates(base, corner.removed), catalog: CATALOG, grid: makeGrid(WIDE_DIMS),
    candidates: [corner.candidate],
  });
  assert.equal(out.shots.length, 3);
  const row = out.diagnostics.targets[0];
  assert.ok(row.predicted.coveredIn.length + row.predicted.informativeIn.length > 0);

  // 整组跨整个模型四角：连最小倍率都装不下
  const span = roundCandidate(base, { id: 'span', cells: [[0, 3, 0], [8, 3, 8], [0, 3, 8], [8, 3, 0]] });
  const out2 = plan({
    model: withPlates(base, span.removed), catalog: CATALOG, grid: makeGrid(WIDE_DIMS),
    candidates: [span.candidate],
  });
  assert.equal(out2.shots.length, 3, '装不下也必须给满三张（固定预算）');
  const row2 = out2.diagnostics.targets[0];
  assert.equal(row2.shotCount, 0);
  assert.equal(row2.reason, 'group-does-not-fit-smallest-zoom');
  assert.ok(out2.shots.every((s) => s.coveredIds.length === 0));
  assert.ok(out2.diagnostics.viewCost.droppedTargets.includes('span'));
});

// ── 5. 入框 / 投影 / 预估与实际 ─────────────────────────────────────────────

test('入框双向复核：coveredIds 恰是整组投影都在画幅内并留 ≥4px 边距的候选（独立走 projectVoxelToView）', () => {
  const { base, candidates, dims, spots } = scatteredFixture();
  const grid = makeGrid(dims);
  const out = plan({ model: base, catalog: CATALOG, grid, candidates });
  for (const shot of out.shots) {
    const view = viewOfShot(shot);
    for (const [id, cells] of Object.entries(spots)) {
      const box = groupPixelBox(grid, view, cells);
      const minMargin = Math.min(box.minX, box.minY, SIZE - 1 - box.maxX, SIZE - 1 - box.maxY);
      const claimed = shot.coveredIds.includes(id);
      if (claimed) {
        assert.ok(box.minX >= 4 - 1e-6 && box.maxX <= SIZE - 1 - 4 + 1e-6
          && box.minY >= 4 - 1e-6 && box.maxY <= SIZE - 1 - 4 + 1e-6,
        `声称覆盖 ${id} 就必须整组入框且留 ≥4px（实测边距 ${minMargin}）`);
      } else {
        assert.ok(!(box.minX >= 4 - 1e-6 && box.maxX <= SIZE - 1 - 4 + 1e-6
          && box.minY >= 4 - 1e-6 && box.maxY <= SIZE - 1 - 4 + 1e-6),
        `未声称覆盖 ${id} 时它就不得完全入框并留边距`);
      }
    }
  }
  // diagnostics 的 coveredIds 与 shots 的 coveredIds 必须逐张一致。
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(out.diagnostics.shots[i].coveredIds, out.shots[i].coveredIds);
  }
});

test('投影分辨率：诊断里的像素量自洽，逐件「有信息」的仲裁只用公开阈值 + 报出的像素量', () => {
  const { base, candidates, dims } = eccentricFixture();
  const out = plan({ model: base, catalog: CATALOG, grid: makeGrid(dims), candidates });
  for (const shotDiag of out.diagnostics.shots) {
    const shot = out.shots.find((s) => s.photoId === shotDiag.photoId);
    // pxScale = (size-1) / (2 * hw)（正交、正方形画幅，两轴同尺度）
    const expected = (SIZE - 1) / (2 * shot.cam.hw);
    assert.ok(Math.abs(shotDiag.pxScale - expected) <= 1e-3,
      `pxScale 必须等于 (size-1)/(2hw)（报 ${shotDiag.pxScale}，算 ${expected}）`);
    assert.ok(Math.abs(shotDiag.marginPixels - SAFETY_MARGIN_PX) <= 0.05,
      `安全边距像素必须等于半幅 6% 与 4px 取大（报 ${shotDiag.marginPixels}）`);
    assert.ok(shotDiag.marginPixels >= 4 - 1e-6, '安全边距像素下限 4px');
  }
  for (const row of out.diagnostics.targets) {
    for (const part of row.predicted.parts) {
      for (const s of part.perShot) {
        const verdict = arbitratePart(s.similar);
        assert.equal(s.viaTop, verdict.topOk, `${part.id}@${s.photoId} 顶面可见判定必须与公开阈值一致`);
        assert.equal(s.viaArc, verdict.arcOk, `${part.id}@${s.photoId} 角隙判定必须与公开阈值一致`);
        assert.equal(s.informative, verdict.informative);
        if (s.informative) {
          assert.ok(s.similar.topMinDiameterPx >= 10 - 1e-6 || s.similar.gapWidthsPx.some((w) => w >= 4.5 - 1e-6),
            '有信息必须至少有一条分辨率足够的通道（不许把整组入框当可辨）');
        }
      }
    }
  }
  // 倍率越高，同一物理量的像素越多（线性）：逐张对比 pxScale 与 zoom。
  const scales = out.diagnostics.shots.map((s) => ({ zoom: s.zoom, px: s.pxScale }));
  for (const a of scales) {
    for (const b of scales) {
      if (a.zoom > b.zoom) assert.ok(a.px > b.px, '倍率更高的特写必须给出更大的像素尺度');
    }
  }
});

/** 安全边距像素：与规划器同一口径（半幅的 6% 与 4px 取大，再折成像素）。 */
const SAFETY_MARGIN_PX = Math.max(0.06 * (SIZE - 1) / 2, 4);

test('预估与实际分开：predicted 是几何预测，actual 用真正发出的相机独立重算', () => {
  const { base, candidates, dims } = scatteredFixture();
  const out = plan({ model: base, catalog: CATALOG, grid: makeGrid(dims), candidates });
  for (const row of out.diagnostics.targets) {
    assert.ok(row.predicted && row.actual, '每个目标都必须同时给 predicted 与 actual');
    assert.ok(Array.isArray(row.predicted.coveredIn));
    assert.ok(Array.isArray(row.predicted.informativeIn));
    assert.ok(Array.isArray(row.predicted.allPartsInformativeIn));
    assert.equal(row.actual.length, 3, 'actual 逐张列出（三张都在）');
    for (const a of row.actual) {
      assert.equal(typeof a.wholeGroupInFrame, 'boolean');
      assert.equal(typeof a.wholeGroupWithMargin, 'boolean');
      assert.ok(a.wholeGroupWithMargin ? a.marginPx >= 4 - 1e-6 : a.marginPx === null);
      assert.ok(Number.isFinite(a.frameMarginPxSigned));
      assert.ok(a.projectedWidthPx > 0 && a.projectedHeightPx > 0);
    }
    const actualCovered = row.actual.filter((a) => a.wholeGroupWithMargin).map((a) => a.photoId);
    assert.deepEqual(actualCovered, row.predicted.coveredIn, '预测入框与实际重投影必须一致');
    // 预测的「有信息」只能出现在真正入框的机位里。
    for (const id of row.predicted.informativeIn) assert.ok(actualCovered.includes(id));
    for (const id of row.predicted.allPartsInformativeIn) assert.ok(row.predicted.informativeIn.includes(id));
  }
});

test('判据自洽：诊断里的双视角计数与 diagnostics.shots 的掩码独立重算一致（含两非共线）', () => {
  const { base, candidates, dims } = scatteredFixture();
  const out = plan({ model: base, catalog: CATALOG, grid: makeGrid(dims), candidates });
  const recount = recountCriteria(out);
  for (const key of Object.keys(recount)) {
    assert.equal(recount[key], out.diagnostics.counts[key], `${key} 必须与独立重算一致`);
  }
  assert.deepEqual(out.diagnostics.selection.values, {
    twoViewAllParts: out.diagnostics.counts.twoViewAllParts,
    twoViewTarget: out.diagnostics.counts.twoViewTarget,
    partViewInfoSum: out.diagnostics.counts.partViewInfoSum,
    twoViewCovered: out.diagnostics.counts.twoViewCovered,
    oneViewAllParts: out.diagnostics.counts.oneViewAllParts,
    oneViewTarget: out.diagnostics.counts.oneViewTarget,
    oneViewCovered: out.diagnostics.counts.oneViewCovered,
    spreadMin: out.diagnostics.selection.values.spreadMin,
    spreadMean: out.diagnostics.selection.values.spreadMean,
    zoomMilli: out.diagnostics.selection.values.zoomMilli,
  });
  assert.deepEqual(out.diagnostics.selection.order, [
    'twoViewAllParts', 'twoViewTarget', 'partViewInfoSum', 'twoViewCovered',
    'oneViewAllParts', 'oneViewTarget', 'oneViewCovered',
    'spreadMin', 'spreadMean', 'zoomMilli',
  ]);
  // 主目标优先：先比「整组每颗都两处有信息」，再比「整组两处各有信息」。
  const v = out.diagnostics.selection.values;
  assert.ok(v.twoViewAllParts <= v.twoViewTarget);
  assert.ok(v.twoViewTarget <= v.oneViewTarget);
  assert.ok(v.oneViewCovered <= out.diagnostics.counts.qualified);
  assert.equal(v.zoomMilli, Math.round(out.shots.reduce((s, sh) => s + sh.zoom, 0) * 1000));
});

// ── 6. 极端方向池 / size 转交 ───────────────────────────────────────────────

test('极端：72 个方向全被原图占满时仍给固定三张，并如实报告「排除放宽 + 共线放宽」', () => {
  const { base, candidates, dims } = eccentricFixture();
  // 把 retakePoses() 的 72 个方向全注册成原图：每个候选方向都与某张原图 |dot| = 1。
  const colorViews = retakePoses().map((p) => {
    const cam = makeRetakeCamera({ dims, az: p.az, el: p.el, size: 320 });
    return {
      photoId: p.photoId, w: 320, h: 320, cam,
      mask: new Uint8Array(320 * 320), colorImg: new Uint8Array(3 * 320 * 320),
    };
  });
  const out = plan({ model: base, catalog: CATALOG, grid: makeGrid(dims, colorViews), candidates });
  assert.equal(out.shots.length, 3, '预算不可让步：装不下/被排除也要给满三张');
  const reasons = out.diagnostics.warnings.map((w) => w.reason);
  assert.ok(reasons.includes('original-direction-exclusion-relaxed'), '必须如实报出同向排除被放宽');
  assert.ok(reasons.includes('pose-collinearity-relaxed'), '必须如实报出三张之间的共线被放宽');
  assert.ok(out.diagnostics.poseIndependence.relayPairs < 3);
  assert.equal(out.diagnostics.search.directionsRelaxed, 3);
  // 共线方向不能构成独立证据：双视角计数仍然按真实几何算（不是看「凑不满就放宽计数」）。
  const recount = recountCriteria(out);
  assert.equal(recount.twoViewCovered, out.diagnostics.counts.twoViewCovered);
  for (const shot of out.shots) assert.ok(shot.zoom > 1 + 1e-9);
  for (const view of colorViews) assert.ok(!out.shots.some((s) => s.photoId === view.photoId));
});

test('size 参数被转交：640 下仍是三张、安全边距像素下限仍生效', () => {
  const { base, candidates, dims } = eccentricFixture();
  const out = planActiveRoundShots({ model: base, catalog: CATALOG, grid: makeGrid(dims), candidates, size: 640 });
  assert.equal(out.shots.length, 3);
  for (const shot of out.shots) assert.equal(shot.size, 640);
  assert.equal(out.diagnostics.size, 640);
  for (const s of out.diagnostics.shots) {
    assert.ok(s.marginPixels >= 4 - 1e-6, `安全边距必须 ≥ 4px（收到 ${s.marginPixels}）`);
  }
  // 同一几何、更小的画幅 ⇒ 每单位画幅的像素尺度完全相同：pxScale/(size-1) = level/(2*hw) 与画幅无关。
  const big = plan({ model: base, catalog: CATALOG, grid: makeGrid(dims), candidates });
  for (const small of out.diagnostics.shots) {
    const large = big.diagnostics.shots.find((s) => s.zoom === small.zoom && s.az === small.az && s.el === small.el);
    if (!large) continue;
    const perPixelSmall = small.pxScale / (640 - 1);
    const perPixelLarge = large.pxScale / (SIZE - 1);
    assert.ok(Math.abs(perPixelSmall - perPixelLarge) <= 1e-6,
      `pxScale 必须与画幅成正比（${small.pxScale}@640 vs ${large.pxScale}@1280）`);
  }
});

// ── 7. 确定性 / 输入不变 ────────────────────────────────────────────────────

test('确定性：重复调用逐字节一致，深度冻结的入参不被改动', () => {
  const { base, candidates, dims } = scatteredFixture();
  const grid = makeGrid(dims);
  const frozen = deepFreeze(JSON.parse(JSON.stringify({ model: base, candidates })));
  const first = plan({ model: frozen.model, catalog: CATALOG, grid, candidates: frozen.candidates });
  const second = plan({ model: frozen.model, catalog: CATALOG, grid, candidates: frozen.candidates });
  assert.equal(JSON.stringify(first), JSON.stringify(second), '同输入必须逐字节一致');
  // 冻结的入参若被改写会抛错；这里再显式核对关键字段未变。
  assert.deepEqual(frozen.model.parts.length, base.parts.length);
  assert.equal(first.diagnostics.usedReferences, false);
  assert.equal(first.diagnostics.readPhotoPixels, false);
  // 改候选 id 不改变相机（不按 id 特化）。
  const renamed = frozen.candidates.map((c, i) => ({ ...c, id: `zz-${i}` }));
  const third = plan({ model: frozen.model, catalog: CATALOG, grid, candidates: renamed });
  assert.deepEqual(third.shots.map((s) => s.az), first.shots.map((s) => s.az));
  assert.deepEqual(third.shots.map((s) => s.el), first.shots.map((s) => s.el));
  assert.deepEqual(third.shots.map((s) => s.zoom), first.shots.map((s) => s.zoom));
});

// ── 8. 预算：方向剪枝路径（有限启发式，不保证全局最优）──────────────────────

test('预算剪枝：大模型 + 64 个 8 颗候选时确定性剪掉方向，工作仍在上限内且结果合法', () => {
  // 24×24×4 层 1×1 砖（2304 个实体）+ 512 个互不重叠的可替换格
  const parts = [];
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 24; x++) {
      for (let z = 0; z < 24; z++) parts.push(P(`b-${x}-${y}-${z}`, '3005', 4, [x, y * 3, z]));
    }
  }
  const base = modelOf(parts);
  const topY = 12;
  const plates = [];
  const made = [];
  for (let i = 0; i < 64; i++) {
    const cells = [];
    for (let k = 0; k < 8; k++) {
      const n = i * 8 + k;
      cells.push([n % 24, topY, Math.floor(n / 24) % 24]);
    }
    const id = `big${i}`;
    const removedIds = cells.map((_, k) => `${id}-p${k}`);
    const addedIds = cells.map((_, k) => `${id}-r${k}`);
    const removed = cells.map((c, k) => P(removedIds[k], '3024', 4, c));
    const added = cells.map((c, k) => P(addedIds[k], '4073', 4, c));
    plates.push(...removed);
    made.push({
      candidate: {
        id,
        kind: 'round',
        model: modelOf([...base.parts, ...added]),
        removedIds,
        addedIds,
        physical: { valid: true, reasons: [] },
      },
      removed,
    });
  }
  const model = modelOf([...base.parts, ...plates]);
  const dims = { xStuds: 24, yPlates: 20, zStuds: 24 };
  const out = plan({ model, catalog: CATALOG, grid: makeGrid(dims), candidates: made.map((m) => m.candidate) });
  assert.equal(out.shots.length, 3);
  assert.ok(out.diagnostics.search.directionsPrunedByBudget > 0, '必须真的走了预算剪枝路径');
  assert.ok(out.diagnostics.search.directionsUsed < out.diagnostics.search.directionsAvailable + 0);
  assert.ok(out.diagnostics.search.directionsUsed >= 6, '剪枝后至少保留 6 个方向');
  assert.ok(out.diagnostics.cost.work < out.diagnostics.cost.workLimit, '实测工作量必须低于上限');
  const dirs = out.shots.map((s) => dirOf(s.az, s.el));
  for (let a = 0; a < 3; a++) {
    for (let b = a + 1; b < 3; b++) assert.ok(absDot(dirs[a], dirs[b]) <= 0.9 + 1e-9);
  }
  // 剪枝只是启发式：必须明说没有全局最优保证。
  assert.match(out.diagnostics.limitations.join('\n'), /不保证全局最优/);
  assert.ok(out.diagnostics.counts.twoViewAllParts >= 1, '这样规整的布局应当有不少两处每颗都有信息的候选');
});
