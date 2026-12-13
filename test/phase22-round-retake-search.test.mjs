// Phase 22-C：冻结 21-C 单轮池 + 只替换观测网格重放的接口测试。
//
// 诚实声明：
//  · 物理全部真实：基线/候选由真实目录件号、真实 `validate` 双审计、真实两源（19-C/19-B、20-D）得出；
//    本文件既不注入也不替换两个候选来源。
//  · 照片证据分两类：
//      - 合成用例里 21-A/21-B 由本文件注入，只返回受控的 photoId 列表与颜色——这些断言只证明
//        「冻结/重放的口径与门禁」，不构成照片证据质量声明；
//      - 真实原图用例（cottage 控制照片）跑真实的 21-A/21-B 本体，只读照片与目录，
//        **不读真值文件、不读 out/、不读任何历史分数或旧报告**。
//  · 追加机位一律是合成的机位声明（没有真实像素），用来验证「观测网格换了、证据就重算」的机制；
//    真实补拍渲染是 22-D 的职责。

import test from 'node:test';
import assert from 'node:assert/strict';

import { partBoxes } from '../src/core/collision/boxes.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { buildMultilayerIndex } from '../tools/multilayer-catalog.mjs';
import { runRoundSearch } from '../tools/round-search.mjs';
import { scoreRoundEvidence } from '../tools/round-evidence.mjs';
import { estimateRoundColors } from '../tools/round-colors.mjs';
import { freezeRoundPool, MAX_OBSERVATION_VIEWS, __test } from '../tools/round-retake-search.mjs';
import { loadSuiteCatalog, selectSpecs, diagnoseSample } from '../tools/eval-candidate-reachability.mjs';
import { CATALOG } from './helpers/structure-fixture.mjs';

const DIMS = { xStuds: 4, yPlates: 2, zStuds: 2 };
/** 真实机位：wall_0 / wall_180 共线，wall_90 与两者非共线。 */
const VIEWS = [['wall_0', [0, 0, 1]], ['wall_90', [1, 0, 0]], ['wall_180', [0, 0, -1]]];
/** 追加的三个新机位（合成声明，只验证机制）：两两不同方向，且与三条原机位都不同方向。 */
const RETAKES = Object.freeze([
  { photoId: 'retake_45', cam: { dir: [1, 0.15, 1] } },
  { photoId: 'retake_165', cam: { dir: [-1, 0.15, 1] } },
  { photoId: 'retake_285', cam: { dir: [0.4, 0.15, -1] } },
]);

const P = (id, part, color, at, step = 1) => ({
  id, part, color, at: [...at], rot: 0, step, status: 'inferred',
});

/** 基线：2×4 底板 + 上方 2×4 板（顶板待换成圆板）。与 21-C 测试同一套真实件号。 */
const baselineModel = () => ({
  format: 'brickbuild',
  parts: [P('B', '3020', 4, [0, 0, 0]), P('A', '3020', 4, [0, 1, 0])],
});

function makeGrid(model, views = VIEWS, dims = DIMS) {
  const grid = new VoxelGrid(dims);
  for (const part of model.parts) {
    for (const box of partBoxes(part, CATALOG.parts[part.part])) {
      for (let y = Math.floor(box.y0); y < Math.ceil(box.y1); y++) {
        for (let z = Math.floor(box.z0); z < Math.ceil(box.z1); z++) {
          for (let x = Math.floor(box.x0); x < Math.ceil(box.x1); x++) grid.set(x, y, z, 1);
        }
      }
    }
  }
  Object.defineProperty(grid, 'colorViews', {
    value: views.map(([photoId, dir]) => ({ photoId, cam: { dir } })),
    writable: true, configurable: true, enumerable: false,
  });
  return grid;
}

/**
 * 派生一个「多看了几张照片」的观测网格：`Object.create(grid)` 沿原型链保住 `get`/`idx`/`inBounds`
 * 与不可枚举的投影闭包，只把 `colorViews` 换成「原视角 + 追加视角」，**不写**原网格。
 * 这正是 common.md 要的「不能用 JSON 拷贝网格」。
 */
function withViews(grid, extraViews, { pixelSize = null } = {}) {
  const derived = Object.create(grid);
  const views = [
    ...grid.colorViews.map((view) => (pixelSize === null
      ? view
      : { ...view, w: pixelSize, h: pixelSize })),
    ...extraViews,
  ];
  Object.defineProperty(derived, 'colorViews', {
    value: views, writable: true, configurable: true, enumerable: false,
  });
  return derived;
}

const replaceView = (grid, photoId, view) => {
  const derived = Object.create(grid);
  Object.defineProperty(derived, 'colorViews', {
    value: grid.colorViews.map((entry) => (entry.photoId === photoId ? view : entry)),
    writable: true, configurable: true, enumerable: false,
  });
  return derived;
};

const dropView = (grid, photoId) => {
  const derived = Object.create(grid);
  Object.defineProperty(derived, 'colorViews', {
    value: grid.colorViews.filter((entry) => entry.photoId !== photoId),
    writable: true, configurable: true, enumerable: false,
  });
  return derived;
};

/** 回包一致性：基线、差集、逐件 id 唯一、预算口径。 */
function assertEnvelope(result, model) {
  assert.ok(result && Array.isArray(result.candidates), '回包必须有 candidates');
  assert.equal(result.baseline, model, 'baseline 必须是入参原模型（同一对象）');
  const { stats } = result;
  assert.ok(Array.isArray(stats.errors));
  assert.equal(stats.attempted, result.candidates.length);
  assert.equal(stats.ordinary + stats.repair, stats.attempted);
  assert.ok(stats.ordinary <= 128 && stats.repair <= 128, '两源各 128 上限');
  assert.ok(stats.attempted <= 256, '总尝试 ≤ 256');
  assert.equal(stats.valid, result.candidates.filter((c) => c.physical.valid).length);
  const beforeIds = new Set(model.parts.map((part) => part.id));
  const rowIds = new Set();
  const addedIds = new Set();
  for (const row of result.candidates) {
    assert.equal(typeof row.id, 'string');
    assert.ok(row.id);
    assert.ok(!rowIds.has(row.id), `候选 id 重复：${row.id}`);
    rowIds.add(row.id);
    assert.ok(row.source === 'ordinary' || row.source === 'repair');
    assert.equal(typeof row.kind, 'string');
    assert.ok(['ordinary', 'repair'].includes(row.source));
    assert.ok(Array.isArray(row.model.parts) && row.model.parts.length > 0);
    const afterIds = new Set(row.model.parts.map((part) => part.id));
    const expectedRemoved = [...beforeIds].filter((id) => !afterIds.has(id)).sort();
    const expectedAdded = [...afterIds].filter((id) => !beforeIds.has(id)).sort();
    assert.deepEqual([...row.removedIds].sort(), expectedRemoved, `${row.id} removedIds 与真实差集不符`);
    assert.deepEqual([...row.addedIds].sort(), expectedAdded, `${row.id} addedIds 与真实差集不符`);
    for (const id of row.addedIds) {
      assert.ok(!addedIds.has(id), `新增件 id 跨候选重复：${id}`);
      addedIds.add(id);
      assert.match(id, /^r21-\d+-\d+/, '21-C 必须已把新增件 id 规范化成 r21-<行号>-<序号>');
    }
    assert.equal(typeof row.physical.valid, 'boolean');
    assert.ok(Array.isArray(row.physical.reasons));
    assert.equal(typeof row.evidence.supported, 'boolean');
    assert.ok(row.evidence.score >= 0 && row.evidence.score <= 1);
    assert.equal(typeof row.eligible, 'boolean');
    if (!row.physical.valid) assert.equal(row.evidence.supported, false, '物理无效不得计成照片支持');
  }
  if (result.selectedId === null) {
    assert.deepEqual(result.selected, model, '弃权时 selected 必须是基线');
  } else {
    const chosen = result.candidates.find((row) => row.id === result.selectedId);
    assert.ok(chosen, '选中必须来自候选');
    assert.equal(chosen.eligible, true);
    assert.equal(chosen.physical.valid, true);
    assert.notEqual(chosen.kind, 'variant', 'variant 恒不可选');
    assert.deepEqual(result.selected, chosen.coloredModel ?? chosen.model);
  }
  return result;
}

const json = (value) => JSON.stringify(value);

/** 按「结构（id/kind/差集/物理）」和「证据/可选性/颜色」分别比较两行。 */
const structuralKeyOf = (row) => json({
  id: row.id,
  source: row.source,
  kind: row.kind,
  removedIds: [...row.removedIds],
  addedIds: [...row.addedIds],
  physical: { valid: row.physical.valid, reasons: [...row.physical.reasons] },
});

const evidenceKeyOf = (row) => json({
  evidence: row.evidence,
  eligible: row.eligible,
  colors: row.colors,
  coloredModel: row.coloredModel,
});

// ── 1. 冻结一次 + replay(原网格) 必须与 21-C `runRoundSearch` 逐字段一致 ─────
test('22-C 冻结：replay(原网格) 与 21-C runRoundSearch 完全一致（真实两源 + 真实 21-A/21-B）', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const index = buildMultilayerIndex(CATALOG);
  const modelSnapshot = json(model);
  const dataSnapshot = Array.from(grid.data);

  const frozen = freezeRoundPool({ model, catalog: CATALOG, grid, index });
  // 生产默认依赖就是 21-A/21-B 本体：重放不会换掉判别/取色实现。
  assert.equal(frozen.dependencies.scoreRoundEvidence, scoreRoundEvidence);
  assert.equal(frozen.dependencies.estimateRoundColors, estimateRoundColors);

  assertEnvelope(frozen.original, model);
  assert.deepEqual(json(frozen.candidates), json(frozen.original.candidates));
  assert.deepEqual(Object.keys(frozen).sort(), ['candidates', 'dependencies', 'original', 'replay', 'views'],
    '冻结回包只提供 candidates/replay/views/original/dependencies');

  const reference = runRoundSearch({
    model, catalog: CATALOG, grid, index, scoreRoundEvidence, estimateRoundColors,
  });
  assertEnvelope(reference, model);
  assert.deepEqual(reference.stats.errors, []);
  assert.deepEqual(json(frozen.candidates), json(reference.candidates), '冻结候选必须与 21-C 逐字段一致');
  assert.equal(frozen.original.selectedId, reference.selectedId);
  assert.deepEqual(frozen.original.stats, reference.stats);

  const replayed = frozen.replay(grid);
  assertEnvelope(replayed, model);
  assert.deepEqual(replayed.stats, reference.stats);
  assert.equal(replayed.selectedId, reference.selectedId);
  assert.deepEqual(json(replayed.selected), json(reference.selected));
  assert.deepEqual(json(replayed.candidates), json(reference.candidates), 'replay(原网格) 必须与 21-C 逐字段一致');

  // 两个源都真的跑过：普通池与修复池都有行，圆板候选与外形增删候选都在。
  assert.ok(frozen.original.stats.ordinary > 0 && frozen.original.stats.repair > 0);
  assert.ok(frozen.candidates.some((row) => row.kind === 'round'));
  assert.ok(frozen.candidates.some((row) => row.source === 'ordinary'));

  assert.equal(json(model), modelSnapshot, '冻结不得改写基线模型');
  assert.deepEqual(Array.from(grid.data), dataSnapshot, '冻结不得改写原网格');
  // 机位表原样暴露，方向就是 `colorViews[].cam.dir` 原值。
  assert.deepEqual(frozen.views, VIEWS.map(([photoId, dir]) => ({ photoId, dir })));
});

// ── 2. 冻结候选对外可规划；重复重放稳定且互不污染 ───────────────────────────
test('22-C 冻结候选可规划：重复重放逐字段相同，冻结候选与输入都不被污染', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const index = buildMultilayerIndex(CATALOG);

  const frozen = freezeRoundPool({ model, catalog: CATALOG, grid, index });
  const frozenSnapshot = json(frozen.candidates);
  const modelSnapshot = json(model);

  const first = frozen.replay(grid);
  const second = frozen.replay(grid);
  assert.deepEqual(json(second.candidates), json(first.candidates), '同一池多次重放必须一致');
  assert.deepEqual(second.stats, first.stats);
  assert.equal(second.selectedId, first.selectedId);
  assert.notEqual(first, second, '每次重放返回独立回包');
  assert.notEqual(first.candidates, frozen.candidates, '重放不得复用冻结候选数组');
  assert.equal(json(frozen.candidates), frozenSnapshot, '重放不得改写冻结候选');
  assert.equal(json(model), modelSnapshot, '重放不得改写基线模型');

  // 冻结候选本身是可规划的完整行：id 稳定、差集自洽、物理与证据字段齐全。
  for (const row of frozen.candidates) {
    for (const key of ['id', 'kind', 'model', 'removedIds', 'addedIds', 'physical', 'evidence', 'colors', 'coloredModel', 'eligible']) {
      assert.ok(Object.hasOwn(row, key), `冻结候选 ${row.id} 缺字段 ${key}`);
    }
  }
  assert.ok(frozen.candidates.every((row) => row.source === 'ordinary' || row.source === 'repair'));
});

// ── 3. 只替换圆板证据：追加三个新机位后圆板重算，非圆板行与旧赢家不动 ────────
const hasRetakes = (grid) => {
  const ids = (Array.isArray(grid?.colorViews) ? grid.colorViews : []).map((view) => view.photoId);
  return ids.includes('retake_45') && ids.includes('retake_165');
};

/** 合成的 21-A/21-B：只在观测网格里出现两个新机位时才给出支持，故「证据重算」可被观测到。 */
const retakeA = (input) => (hasRetakes(input?.grid)
  ? { supported: true, score: 0.9, reason: 'synthetic-retake-evidence', evidence: ['retake_45', 'retake_165'] }
  : { supported: false, score: 0, reason: 'no-retake-view', evidence: [] });
const retakeB = (input) => ({
  parts: input.candidate.addedIds.map((id) => (hasRetakes(input?.grid)
    ? {
      id, color: 4, confidence: 0.9, supported: true,
      reason: 'synthetic-retake-color', evidence: ['retake_45', 'retake_165'],
    }
    : {
      id, color: null, confidence: 0, supported: false, reason: 'no-retake-view', evidence: [],
    })),
});

test('22-C 只替换圆板证据：追加三个新机位后圆板证据重算并被采纳，非圆板行与旧赢家逐字段不动', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const index = buildMultilayerIndex(CATALOG);

  const frozen = freezeRoundPool({
    model, catalog: CATALOG, grid, index,
    scoreRoundEvidence: retakeA, estimateRoundColors: retakeB,
  });
  assertEnvelope(frozen.original, model);
  const reference = runRoundSearch({
    model, catalog: CATALOG, grid, index, scoreRoundEvidence: retakeA, estimateRoundColors: retakeB,
  });
  assert.deepEqual(json(frozen.replay(grid).candidates), json(reference.candidates), '注入同一对 21-A/21-B 时仍与 21-C 一致');
  // 原网格上没有任何圆板证据 → 21-C 弃权，且没有任何可选行（含旧赢家）。
  assert.equal(frozen.original.selectedId, null);
  assert.equal(frozen.candidates.filter((row) => row.eligible).length, 0);
  const frozenSnapshot = json(frozen.candidates);

  const retakeGrid = withViews(grid, RETAKES);
  const replayed = frozen.replay(retakeGrid);
  assertEnvelope(replayed, model);
  assert.equal(replayed.stats.attempted, frozen.original.stats.attempted, '追加机位不得改变候选池');

  let roundRows = 0;
  for (let i = 0; i < frozen.candidates.length; i++) {
    const before = frozen.candidates[i];
    const after = replayed.candidates[i];
    assert.equal(structuralKeyOf(after), structuralKeyOf(before), `候选 ${before.id} 结构漂移`);
    if (before.kind === 'round') {
      roundRows++;
      // 圆板证据必须真的按新观测重算，而不是沿用冻结值。
      assert.equal(after.evidence.supported, true, `圆板 ${before.id} 的证据必须被新机位重算`);
      assert.deepEqual(after.evidence.evidence, ['retake_45', 'retake_165']);
      assert.equal(after.evidence.score, 0.9);
      assert.ok(after.colors && after.colors.parts.every((entry) => entry.supported === true && entry.color === 4));
      assert.ok(after.coloredModel, '证据成立时必须给出彩色版本');
      assert.equal(after.eligible, true);
      assert.equal(before.eligible, false, '原网格上该圆板不可选');
      continue;
    }
    assert.equal(evidenceKeyOf(after), evidenceKeyOf(before),
      `${before.source}/${before.kind} 行 ${before.id} 的证据/可选性不得随观测配置变化`);
  }
  assert.ok(roundRows > 0, '真实修复池必须给出圆板候选');
  assert.match(replayed.selectedId ?? '', /^p20d-/, '新证据使圆板可选后，选择应落到圆板候选上');
  assert.equal(json(frozen.candidates), frozenSnapshot, '重放不得污染冻结候选');
  // 旧赢家（普通/外形）根本没有可选行，故「不被换掉」由 eligible=false 稳定表达。
  for (const row of replayed.candidates.filter((entry) => entry.kind !== 'round')) {
    assert.equal(row.eligible, false);
  }
});

// ── 4. 更高分辨率同机位 / 追加机位：机位表校验与占用 ────────────────────────
test('22-C 高分辨率同机位：机位不变（只换像素尺寸）时与原网格重放逐字段一致', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const index = buildMultilayerIndex(CATALOG);
  const frozen = freezeRoundPool({ model, catalog: CATALOG, grid, index });

  const hd = withViews(grid, [], { pixelSize: 1280 });
  assert.deepEqual(hd.colorViews.map((view) => [view.photoId, view.cam.dir]), VIEWS.map(([id, dir]) => [id, dir]));
  const replayed = frozen.replay(hd);
  assertEnvelope(replayed, model);
  assert.deepEqual(json(replayed.candidates), json(frozen.candidates), '同机位换分辨率不得改候选与证据');
  assert.deepEqual(replayed.stats, frozen.original.stats);
});

test('22-C 观测网格边界：机位总数上限 8（原视角 + 补拍一律计入）', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const index = buildMultilayerIndex(CATALOG);
  const frozen = freezeRoundPool({ model, catalog: CATALOG, grid, index });
  assert.equal(MAX_OBSERVATION_VIEWS, 8);

  const five = withViews(grid, RETAKES.slice(0, 2));
  assert.equal(five.colorViews.length, 5);
  assert.doesNotThrow(() => frozen.replay(five), '5 个机位合法');

  const eight = withViews(grid, RETAKES.concat([
    { photoId: 'retake_extra_1', cam: { dir: [1, 0.3, 0.2] } },
    { photoId: 'retake_extra_2', cam: { dir: [-1, 0.3, 0.2] } },
  ]));
  assert.equal(eight.colorViews.length, 8);
  assert.doesNotThrow(() => frozen.replay(eight), '8 个机位是上限，仍合法');

  const nine = withViews(grid, RETAKES.concat([
    { photoId: 'retake_extra_1', cam: { dir: [1, 0.3, 0.2] } },
    { photoId: 'retake_extra_2', cam: { dir: [-1, 0.3, 0.2] } },
    { photoId: 'retake_extra_3', cam: { dir: [0.2, 0.3, 1] } },
  ]));
  assert.equal(nine.colorViews.length, 9);
  assert.throws(() => frozen.replay(nine), /超过上限 8/);
});

// ── 5. 显式失败：冻结入参与依赖回包 ─────────────────────────────────────────
test('22-C 显式失败：冻结入参缺失/机位缺陷/来源抛错/回包错误都不伪装成弃权', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const index = buildMultilayerIndex(CATALOG);

  assert.throws(() => freezeRoundPool({ catalog: CATALOG, grid, index }), /缺少有效基线模型/);
  assert.throws(() => freezeRoundPool({ model, grid, index }), /缺少合并目录/);
  assert.throws(() => freezeRoundPool({ model, catalog: CATALOG, index }), /缺少诊断网格/);
  assert.throws(() => freezeRoundPool({ model, catalog: CATALOG, grid }), /index 必须是 buildMultilayerIndex/);
  assert.throws(() => freezeRoundPool({
    model, catalog: CATALOG, grid, index: { variants: [], at: null },
  }), /index 必须是 buildMultilayerIndex/);
  assert.throws(() => freezeRoundPool({
    model, catalog: CATALOG, grid, index, scoreRoundEvidence: null,
  }), /必须注入 scoreRoundEvidence/);

  // 机位缺字段：缺 colorViews / 缺 photoId / 缺 cam.dir / 重复 id / 超 8 个
  const noViews = new VoxelGrid(DIMS);
  assert.throws(() => freezeRoundPool({ model, catalog: CATALOG, grid: noViews, index }), /缺少 colorViews/);
  const noId = makeGrid(model, [['wall_0', [0, 0, 1]]]);
  noId.colorViews[0] = { cam: { dir: [0, 0, 1] } };
  assert.throws(() => freezeRoundPool({ model, catalog: CATALOG, grid: noId, index }), /缺少非空 photoId/);
  const noDir = makeGrid(model, [['wall_0', [0, 0, 1]]]);
  noDir.colorViews[0] = { photoId: 'wall_0', cam: {} };
  assert.throws(() => freezeRoundPool({ model, catalog: CATALOG, grid: noDir, index }), /cam\.dir/);
  const dupId = makeGrid(model, [['wall_0', [0, 0, 1]], ['wall_0', [1, 0, 0]]]);
  assert.throws(() => freezeRoundPool({ model, catalog: CATALOG, grid: dupId, index }), /重复 id/);
  const nine = makeGrid(model, VIEWS.concat(
    RETAKES.map((view) => [view.photoId, view.cam.dir]),
    [['extra_1', [1, 0.3, 0.2]], ['extra_2', [-1, 0.3, 0.2]], ['extra_3', [0.2, 0.3, 1]]],
  ));
  assert.equal(nine.colorViews.length, 9);
  assert.throws(() => freezeRoundPool({ model, catalog: CATALOG, grid: nine, index }), /超过上限 8/);

  // 来源抛错：index 的 `at` 抛错必须冒泡成显式错误，不被降级成空池。
  const boomIndex = { ...index, at: () => { throw new Error('index-boom'); } };
  assert.throws(() => freezeRoundPool({ model, catalog: CATALOG, grid, index: boomIndex }), /普通池.*抛错/);

  // 依赖回包错误（21-A 抛错 → assembleRoundSearch 记入 stats.errors）不得被当成弃权。
  assert.throws(() => freezeRoundPool({
    model, catalog: CATALOG, grid, index,
    scoreRoundEvidence: () => { throw new Error('a-boom'); },
  }), /stats\.errors 非空/);
  // 回包缺字段（21-B 回包没有 parts 数组）同理。
  assert.throws(() => freezeRoundPool({
    model, catalog: CATALOG, grid, index,
    scoreRoundEvidence: () => ({ supported: true, score: 0.9, reason: 'ok', evidence: ['wall_0', 'wall_90'] }),
    estimateRoundColors: () => ({ nope: true }),
  }), /stats\.errors 非空/);

  // 失败不污染：同一输入仍能冻结成功（原网格、真实 21-A/21-B）。
  const ok = freezeRoundPool({ model, catalog: CATALOG, grid, index });
  assertEnvelope(ok.original, model);
  assert.deepEqual(ok.original.stats.errors, []);
});

// ── 6. 显式失败：重放的观测网格 ──────────────────────────────────────────────
test('22-C 显式失败：重放拒绝缺原机位/冒名方向/重复 id/同方向追加/JSON 拷贝/改占据', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const index = buildMultilayerIndex(CATALOG);
  const frozen = freezeRoundPool({ model, catalog: CATALOG, grid, index });
  const baselineReplay = json(frozen.replay(grid).candidates);

  assert.throws(() => frozen.replay(null), /必须是对象/);
  assert.throws(() => frozen.replay(dropView(grid, 'wall_90')), /缺少原机位 wall_90/);
  assert.throws(() => frozen.replay(replaceView(grid, 'wall_90', { photoId: 'wall_90', cam: { dir: [0.5, 0.5, 0.6] } })),
    /冒名方向/);
  assert.throws(() => frozen.replay(withViews(grid, [{ photoId: 'wall_0', cam: { dir: [0.3, 0.2, 0.9] } }])),
    /重复 id/);
  assert.throws(() => frozen.replay(withViews(grid, [
    { photoId: 'dup_a', cam: { dir: [1, 0.3, 1] } },
    { photoId: 'dup_b', cam: { dir: [1, 0.3, 1] } },
  ])), /冒名方向/);
  // 追加机位不得冒用既有方向
  assert.throws(() => frozen.replay(withViews(grid, [{ photoId: 'clone', cam: { dir: [1, 0, 0] } }])),
    /冒名方向/);

  // JSON 拷贝网格：闭包丢失 → 显式失败（必须用 Object.create 之类的派生）。
  const copied = JSON.parse(JSON.stringify(grid));
  assert.throws(() => frozen.replay(copied), /禁止 JSON 拷贝网格/);

  // 改占据：只允许替换观测，不允许改体素。
  const mutated = Object.create(grid);
  const data = Array.from(grid.data);
  data[0] = data[0] ? 0 : 1;
  Object.defineProperty(mutated, 'data', { value: data, writable: true, configurable: true, enumerable: false });
  assert.throws(() => frozen.replay(mutated), /体素占据/);

  // 所有失败都不改冻结状态与基线。
  assert.equal(json(frozen.replay(grid).candidates), baselineReplay, '错误路径不得污染正常重放');
});

// ── 7. 漂移门禁：非圆板行与旧赢家被观测改动必须显式失败 ──────────────────────
test('22-C 漂移门禁：候选结构/非圆板证据/旧赢家选择任何漂移都失败，圆板证据允许变', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const index = buildMultilayerIndex(CATALOG);
  const frozen = freezeRoundPool({ model, catalog: CATALOG, grid, index });
  const reference = frozen.replay(grid);

  // 真实路径下把重放回包原样喂回门禁：不该抛。
  assert.doesNotThrow(() => __test.assertNoDrift(
    reference.candidates.map(__test.rowSignature), reference.candidates,
  ));

  const { rowSignature, assertNoDrift, assertSelectionStable } = __test;
  const shapeRow = (over = {}) => ({
    id: 'shape-1',
    source: 'repair',
    kind: 'trim',
    model: { parts: [model.parts[0]] },
    removedIds: ['A'],
    addedIds: [],
    physical: { valid: true, reasons: [] },
    eligible: false,
    evidence: { supported: false, score: 0, reason: 'old-shape-algorithm', evidence: [] },
    colors: null,
    coloredModel: null,
    ...over,
  });
  const roundRow = (over = {}) => ({
    id: 'round-1',
    source: 'repair',
    kind: 'round',
    model: { parts: [model.parts[0]] },
    removedIds: ['A'],
    addedIds: ['r21-9-1'],
    physical: { valid: true, reasons: [] },
    eligible: false,
    evidence: { supported: false, score: 0, reason: 'no-evidence', evidence: [] },
    colors: { parts: [{ id: 'r21-9-1', color: null, confidence: 0, supported: false }] },
    coloredModel: null,
    ...over,
  });

  const shape = rowSignature(shapeRow());
  assert.doesNotThrow(() => assertNoDrift([shape], [shapeRow()]));
  assert.throws(() => assertNoDrift([shape], [shapeRow({
    evidence: { supported: true, score: 0.7, reason: 'new-support', evidence: ['wall_0', 'wall_90'] },
  })]), /非圆板行\/旧赢家漂移/);
  assert.throws(() => assertNoDrift([shape], [shapeRow({ eligible: true })]), /非圆板行\/旧赢家漂移/);
  assert.throws(() => assertNoDrift([shape], [shapeRow({ physical: { valid: false, reasons: ['overlap'] } })]),
    /候选漂移/);
  assert.throws(() => assertNoDrift([shape], [shapeRow({ addedIds: ['r21-9-2'] })]), /候选漂移/);
  assert.throws(() => assertNoDrift([shape], []), /候选数量漂移/);

  // 圆板行的证据/颜色/可选性本来就要被新观测重算 → 允许变，但结构不能变。
  const round = rowSignature(roundRow());
  assert.doesNotThrow(() => assertNoDrift([round], [roundRow({
    eligible: true,
    evidence: { supported: true, score: 0.9, reason: 'supported', evidence: ['retake_45', 'retake_165'] },
    colors: { parts: [{ id: 'r21-9-1', color: 4, confidence: 0.9, supported: true }] },
  })]), '圆板证据允许随新观测变化');
  assert.throws(() => assertNoDrift([round], [roundRow({ addedIds: ['r21-9-1', 'r21-9-2'] })]), /候选漂移/);
  assert.throws(() => assertNoDrift([round], [roundRow({ kind: 'variant' })]), /候选漂移/);

  // 旧赢家选择：原 21-C 选中的是普通/外形行时，复放不得换人。
  const oldWinner = { selectedId: 'ml-7', selectedKind: 'multilayer', selectedIsRound: false, selectedJson: null };
  assert.doesNotThrow(() => assertSelectionStable(oldWinner, { selectedId: 'ml-7', selected: { parts: [] } }));
  assert.throws(() => assertSelectionStable(oldWinner, { selectedId: null, selected: model }), /旧赢家漂移/);
  assert.throws(() => assertSelectionStable(oldWinner, { selectedId: 'ml-8', selected: model }), /旧赢家漂移/);
  // 旧赢家即便 id 不变，模型内容变了也算漂移。
  const withJson = { ...oldWinner, selectedJson: json({ parts: [{ id: 'A' }] }) };
  assert.doesNotThrow(() => assertSelectionStable(withJson, { selectedId: 'ml-7', selected: { parts: [{ id: 'A' }] } }));
  assert.throws(() => assertSelectionStable(withJson, { selectedId: 'ml-7', selected: { parts: [{ id: 'B' }] } }),
    /旧赢家模型漂移/);
  assert.doesNotThrow(() => assertSelectionStable(
    { selectedId: 'round-1', selectedKind: 'round', selectedIsRound: true, selectedJson: null },
    { selectedId: 'round-2', selected: model },
  ), '圆板胜出者允许被新证据换掉');
});

// ── 8. 无真值原图：cottage 控制照片上的真实 21-A/21-B ───────────────────────
test('22-C 无真值原图：真实控制照片上冻结候选与 21-C 一致，追加机位只重算圆板观测', { timeout: 240000 }, async () => {
  const catalog = loadSuiteCatalog();
  const [spec] = selectSpecs(['cottage']); // 只读照片与目录；`spec.truth` 全程不读
  const diagnosis = await diagnoseSample({ spec, catalog });
  const { model, grid } = diagnosis.visualHull;
  assert.ok(Array.isArray(model.parts) && model.parts.length > 0);
  assert.ok(grid && Array.isArray(grid.colorViews) && grid.colorViews.length > 0);
  assert.ok(grid.colorViews.length + RETAKES.length <= MAX_OBSERVATION_VIEWS, '原视角 + 三个补拍仍在 8 以内');
  const index = buildMultilayerIndex(catalog);
  const dataSnapshot = Array.from(grid.data);
  const modelSnapshot = json(model);
  const viewSnapshot = json(grid.colorViews.map((view) => [view.photoId, view.cam.dir]));

  const frozen = freezeRoundPool({ model, catalog, grid, index });
  assert.deepEqual(frozen.original.stats.errors, [], '真实原图上不得有回包/依赖错误');
  assertEnvelope(frozen.original, model);

  const reference = runRoundSearch({
    model, catalog, grid, index, scoreRoundEvidence, estimateRoundColors,
  });
  assert.deepEqual(json(frozen.candidates), json(reference.candidates), '冻结候选必须与 21-C 逐字段一致');
  const replayed = frozen.replay(grid);
  assert.deepEqual(json(replayed.candidates), json(reference.candidates), 'replay(原图) 必须与 21-C 逐字段一致');
  assert.deepEqual(replayed.stats, reference.stats);
  assert.equal(replayed.selectedId, reference.selectedId);

  // 追加三个新机位：候选结构与统计不变；非圆板行证据不动；圆板的逐视角观测确实换了。
  const appended = frozen.replay(withViews(grid, RETAKES));
  assertEnvelope(appended, model);
  assert.deepEqual(appended.stats, reference.stats, '追加机位不得改变候选池与预算口径');
  let sawRetakeDiagnostic = false;
  for (let i = 0; i < reference.candidates.length; i++) {
    const before = reference.candidates[i];
    const after = appended.candidates[i];
    assert.equal(structuralKeyOf(after), structuralKeyOf(before), `${before.id} 结构漂移`);
    if (before.kind !== 'round') {
      assert.equal(evidenceKeyOf(after), evidenceKeyOf(before), `${before.id} 非圆板证据不得随观测变化`);
      continue;
    }
    // 圆板的 21-B 逐件报告必须看得见追加机位（说明证据确实在新网格上重算）。
    const views = after.colors?.parts?.flatMap((entry) => entry.views ?? []) ?? [];
    if (views.some((view) => RETAKES.some((retake) => retake.photoId === view.photoId))) sawRetakeDiagnostic = true;
  }
  assert.ok(sawRetakeDiagnostic, '圆板的新观测必须在 21-B 逐视角诊断里可见');

  // 机位表、体素与模型都不变（原图网格绝不被写）。
  assert.equal(json(model), modelSnapshot);
  assert.deepEqual(Array.from(grid.data), dataSnapshot);
  assert.equal(json(grid.colorViews.map((view) => [view.photoId, view.cam.dir])), viewSnapshot);
  // 缺原机位在真实网格上同样显式失败。
  assert.throws(() => frozen.replay(dropView(grid, grid.colorViews[0].photoId)), /缺少原机位/);
});
