// Phase 21-C：单轮混合搜索与圆板自动选择的接口测试。
//
// 诚实声明：
//  · 物理全部是**真实**的：基线/候选模型都由真实目录件号与 `validate` 双审计得出，
//    每个候选的 `physical` 由 `validate()` + 单连通 + 六结构审计码真实计算，不用手写假布尔值。
//  · 照片证据是**合成**的：21-A/21-B 一律由本文件注入，只返回受控的 photoId 列表与颜色，
//    不读任何照片、不读 out、不读真值；这些断言只证明「口径与选择」，不构成照片证据质量声明。
//  · 两源（19-C/19-B、20-D）是真实实现；本文件既不注入也不替换它们。
import test from 'node:test';
import assert from 'node:assert/strict';

import { validate } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { STRUCTURAL_CODES } from '../src/core/optimize/evaluate.js';
import { buildMultilayerIndex } from '../tools/multilayer-catalog.mjs';
import {
  assembleRoundSearch, runRoundSearch, ORDINARY_LIMIT, REPAIR_LIMIT, TOTAL_LIMIT,
} from '../tools/round-search.mjs';
import { CATALOG } from './helpers/structure-fixture.mjs';

const AUDIT = { seamAudit: true, motionAudit: true };
const STRUCTURAL = new Set(STRUCTURAL_CODES);
const DIMS = { xStuds: 4, yPlates: 2, zStuds: 2 };
/** 真实机位：front/back 共线，side 与两者非共线。 */
const VIEWS = [['wall_0', [0, 0, 1]], ['wall_90', [1, 0, 0]], ['wall_180', [0, 0, -1]]];
const NONCOLLINEAR = ['wall_0', 'wall_90'];
const COLLINEAR = ['wall_0', 'wall_180'];
const SINGLE = ['wall_0'];

const P = (id, part, color, at, step = 1) => ({
  id, part, color, at: [...at], rot: 0, step, status: 'inferred',
});

/** 基线：2×4 底板 + 上方 2×4 板；顶板是本次要换成圆板的单块普通板。 */
const baselineModel = () => ({
  format: 'brickbuild',
  parts: [P('B', '3020', 4, [0, 0, 0]), P('A', '3020', 4, [0, 1, 0])],
});

function makeGrid(model) {
  const grid = new VoxelGrid(DIMS);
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
    value: VIEWS.map(([photoId, dir]) => ({ photoId, cam: { dir } })),
    writable: true, configurable: true, enumerable: false,
  });
  return grid;
}

/** 真实物理判定：validate 双审计零错误 + 单连通 + 六结构审计码清零。 */
function realPhysical(model) {
  const reasons = [];
  const report = validate(model, CATALOG, AUDIT);
  if (!report.ok || report.errors.length) reasons.push('validate-errors');
  if (report.stats?.connectedComponents !== 1) reasons.push('disconnected');
  for (const warning of report.warnings) if (STRUCTURAL.has(warning.code)) reasons.push(warning.code);
  return { valid: reasons.length === 0, reasons };
}

/** 把 A 整块换成 8 颗 1×1 圆板（真实 4073、逐格占据）。 */
const roundParts = (color = 0, prefix = 'local-') => {
  const parts = [];
  for (let x = 0; x < 4; x++) {
    for (let z = 0; z < 2; z++) parts.push(P(`${prefix}${parts.length}`, '4073', color, [x, 1, z], 2));
  }
  return parts;
};
const roundModel = (color = 0) => ({ format: 'brickbuild', parts: [baselineModel().parts[0], ...roundParts(color)] });

function shapeCandidate(model, { id = 'shape-1', kind = 'trim', evidence } = {}) {
  const candidateModel = { format: 'brickbuild', parts: [model.parts[0]] };
  return {
    id, kind, model: candidateModel, removedIds: ['A'], addedIds: [],
    physical: realPhysical(candidateModel),
    evidence: evidence ?? { supported: true, score: 0.5, reason: 'synthetic-shape', evidence: NONCOLLINEAR },
  };
}

function ordinaryCandidate(model, { id = 'ml-1' } = {}) {
  const parts = [model.parts[0], P('local-0', '3022', 4, [0, 1, 0]), P('local-1', '3022', 4, [2, 1, 0])];
  const candidateModel = { format: 'brickbuild', parts };
  return {
    id, kind: 'multilayer', model: candidateModel, removedIds: ['A'], addedIds: ['local-0', 'local-1'],
    physical: realPhysical(candidateModel),
  };
}

function roundCandidate(model, { id = 'round-1', color = 0, valid = null } = {}) {
  const candidateModel = roundModel(color);
  return {
    id, kind: 'round', model: candidateModel,
    removedIds: ['A'], addedIds: candidateModel.parts.slice(1).map((p) => p.id),
    physical: valid ?? realPhysical(candidateModel),
    evidence: { supported: false, score: 0, reason: 'indistinguishable-kind：round', evidence: [] },
  };
}

function variantCandidate(model, { id = 'variant-1' } = {}) {
  const candidateModel = { format: 'brickbuild', parts: [model.parts[0], P('local-0', '3022', 4, [0, 1, 0])] };
  return {
    id, kind: 'variant', model: candidateModel, removedIds: ['A'], addedIds: ['local-0'],
    physical: realPhysical(candidateModel),
    evidence: { supported: true, score: 0.9, reason: 'synthetic-variant', evidence: NONCOLLINEAR },
  };
}

// ── 合成的 21-A/21-B（只证明口径，不证明像素）────────────────────────────────
const supportedA = (input) => {
  assert.ok(input?.candidate, '21-A 必须拿到 candidate');
  return { supported: true, score: 0.8, reason: 'synthetic-support', evidence: NONCOLLINEAR };
};
const colorsFor = (color = 4, { evidence = NONCOLLINEAR, supported = true, extra = {} } = {}) => (input) => ({
  parts: input.candidate.addedIds.map((id) => ({
    id, color: supported ? color : null, confidence: supported ? 0.9 : 0,
    supported, reason: supported ? 'synthetic-color' : 'synthetic-no-color', evidence, ...extra,
  })),
});
const unsupportedA = () => ({ supported: false, score: 0, reason: 'synthetic-unsupported', evidence: [] });

function runAssembly(model, grid, over = {}) {
  return assembleRoundSearch({
    model, catalog: CATALOG, grid,
    ordinaryCandidates: over.ordinary ?? [],
    ordinarySelection: over.ordinarySelection ?? null,
    repairCandidates: over.repair ?? [],
    repairSelectedId: over.repairSelectedId ?? null,
    scoreRoundEvidence: over.scoreRoundEvidence ?? unsupportedA,
    estimateRoundColors: over.estimateRoundColors ?? colorsFor(4),
    sourceErrors: over.sourceErrors ?? [],
  });
}

const addedIdsOf = (row) => new Set(row.addedIds);

/** 回包一致性：差集、逐件 id 唯一、stats 口径。 */
function assertEnvelope(result, model) {
  const { baseline, selected, selectedId, candidates, stats } = result;
  assert.deepEqual(baseline, model, 'baseline 必须是入参原模型');
  assert.ok(Array.isArray(stats.errors));
  assert.equal(stats.attempted, candidates.length, 'attempted 必须等于真实候选行数（含物理失败）');
  assert.equal(stats.ordinary + stats.repair, stats.attempted);
  assert.ok(stats.ordinary <= ORDINARY_LIMIT && stats.repair <= REPAIR_LIMIT);
  assert.ok(stats.attempted <= TOTAL_LIMIT);
  assert.equal(stats.valid, candidates.filter((c) => c.physical.valid).length);
  const ids = new Set();
  const added = new Set();
  const beforeIds = new Set(model.parts.map((p) => p.id));
  for (const row of candidates) {
    assert.equal(typeof row.id, 'string');
    assert.ok(row.id);
    assert.ok(!ids.has(row.id), `候选 id 重复：${row.id}`);
    ids.add(row.id);
    assert.ok(row.source === 'ordinary' || row.source === 'repair');
    const afterIds = new Set(row.model.parts.map((p) => p.id));
    const expectedRemoved = [...beforeIds].filter((id) => !afterIds.has(id)).sort();
    const expectedAdded = [...afterIds].filter((id) => !beforeIds.has(id)).sort();
    assert.deepEqual([...row.removedIds].sort(), expectedRemoved, `${row.id} removedIds 与真实差集不符`);
    assert.deepEqual([...row.addedIds].sort(), expectedAdded, `${row.id} addedIds 与真实差集不符`);
    for (const id of row.addedIds) {
      assert.ok(!added.has(id), `新增件 id 跨候选重复：${id}`);
      added.add(id);
    }
    assert.equal(typeof row.physical.valid, 'boolean');
    assert.ok(Array.isArray(row.physical.reasons));
    assert.equal(typeof row.evidence.supported, 'boolean');
    assert.ok(row.evidence.score >= 0 && row.evidence.score <= 1);
    assert.ok(typeof row.evidence.reason === 'string' && row.evidence.reason.length > 0, `${row.id} 缺明确拒因`);
    assert.ok(Array.isArray(row.evidence.evidence));
    assert.equal(typeof row.eligible, 'boolean');
    if (!row.physical.valid) assert.equal(row.evidence.supported, false, '物理无效不得计成照片支持');
  }
  if (selectedId === null) {
    assert.deepEqual(selected, model, '弃权时 selected 必须是基线');
  } else {
    const chosen = candidates.find((c) => c.id === selectedId);
    assert.ok(chosen, '选中必须来自候选');
    assert.equal(chosen.eligible, true, '选中必须 eligible');
    assert.equal(chosen.physical.valid, true, '选中必须物理可行');
    assert.notEqual(chosen.kind, 'variant', 'variant 恒不可选');
    assert.deepEqual(selected, chosen.coloredModel ?? chosen.model, 'selected 必须是 coloredModel ?? model');
  }
  return selectedId === null ? null : candidates.find((c) => c.id === selectedId);
}

function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  return Object.freeze(value);
}

// ── 1. 选择优先级：普通旧赢家 → 外形旧赢家 → 有证据的圆板 ────────────────────
test('21-C 选择优先级：普通旧赢家优先，其次外形旧赢家，最后才是有证据的圆板', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const ordinary = ordinaryCandidate(model);
  const ordinaryLoser = { ...ordinaryCandidate(model, { id: 'ml-2' }) };
  const shape = shapeCandidate(model);
  const round = roundCandidate(model);
  const ordinarySelection = {
    selectedId: 'ml-1',
    rows: [
      { id: 'ml-1', eligible: true, score: 0.2, reason: 'synthetic-old-ordinary' },
      { id: 'ml-2', eligible: false, score: 0, reason: 'synthetic-old-reject' },
    ],
  };

  const all = runAssembly(model, grid, {
    ordinary: [ordinary, ordinaryLoser], ordinarySelection, repair: [shape, round], repairSelectedId: 'shape-1',
    scoreRoundEvidence: supportedA, estimateRoundColors: colorsFor(4),
  });
  const best = assertEnvelope(all, model);
  assert.equal(all.selectedId, 'ml-1', '普通旧赢家必须先于外形与圆板');
  assert.equal(best.kind, 'multilayer');
  assert.match(best.evidence.reason, /synthetic-old-ordinary/, '必须保留旧算法的原理由');
  assert.equal(best.evidence.supported, false, '普通池没有共同照片证据格式，不得伪造 supported');
  assert.deepEqual(best.evidence.evidence, []);
  // 普通池只有旧赢家可选，其余普通行保留原算法拒因但不可选。
  const loser = all.candidates.find((c) => c.id === 'ml-2');
  assert.equal(loser.eligible, false, '普通池只标旧赢家可选');
  assert.match(loser.evidence.reason, /synthetic-old-reject/, '非赢家也必须保留原算法拒因');
  assert.equal(loser.evidence.supported, false);
  // 圆板证据分更高（0.8），仍不得跨算法比较后压过旧赢家。
  const roundRow = all.candidates.find((c) => c.id === 'round-1');
  assert.equal(roundRow.eligible, true);
  assert.equal(roundRow.evidence.score, 0.8);

  const noOrdinary = runAssembly(model, grid, { repair: [shape, round], repairSelectedId: 'shape-1', scoreRoundEvidence: supportedA });
  assert.equal(noOrdinary.selectedId, 'shape-1', '没有普通旧赢家时保留外形旧赢家');

  const noShape = runAssembly(model, grid, { repair: [round], scoreRoundEvidence: supportedA });
  assert.equal(noShape.selectedId, 'round-1', '没有旧算法赢家时才允许选有证据的圆板');

  const noEvidence = runAssembly(model, grid, { repair: [round] });
  assert.equal(noEvidence.selectedId, null, '没有充分证据必须弃权');
});

// ── 2. 圆板采纳：A/B 双证 + 彩色版本只改新增件颜色 ──────────────────────────
test('21-C 圆板采纳：逐件颜色全支持才生成彩色版本，selected 用彩色模型，且只改新增件', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const round = roundCandidate(model, { color: 0 });
  const result = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: supportedA, estimateRoundColors: colorsFor(4),
  });
  const chosen = assertEnvelope(result, model);
  assert.equal(result.selectedId, 'round-1');
  assert.equal(chosen.kind, 'round');
  assert.equal(chosen.eligible, true);
  assert.ok(chosen.colors && chosen.colors.parts.length === chosen.addedIds.length);
  assert.ok(chosen.colors.parts.every((entry) => entry.supported === true && entry.color === 4));
  assert.ok(chosen.coloredModel, '颜色全支持时必须给出彩色版本');
  assert.deepEqual(result.selected, chosen.coloredModel);

  const added = addedIdsOf(chosen);
  const originalById = new Map(chosen.model.parts.map((p) => [p.id, p]));
  for (const part of chosen.coloredModel.parts) {
    if (added.has(part.id)) {
      assert.equal(part.color, 4, '新增件必须换成 B 的建议色');
      const before = originalById.get(part.id);
      const { color: _a, ...restBefore } = before;
      const { color: _b, ...restAfter } = part;
      assert.deepEqual(restAfter, restBefore, '彩色版本不得改新增件的几何/姿态');
    } else {
      assert.deepEqual(part, originalById.get(part.id), '彩色版本不得改写未新增的零件');
    }
  }
  assert.deepEqual(chosen.model.parts.filter((p) => added.has(p.id)).map((p) => p.color), new Array(8).fill(0));
  assert.deepEqual(result.stats.errors, []);
});

// ── 3. 圆板拒绝：单视角 / 伪 ID / 共线 / 强反证 / 缺色 / 变体 / 物理无效 ──────
test('21-C 圆板拒绝：单视角与伪 ID 不得计成支持，且错回包进 stats.errors', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const round = roundCandidate(model);

  const single = runAssembly(model, grid, {
    repair: [round],
    scoreRoundEvidence: () => ({ supported: true, score: 0.8, reason: 'single', evidence: SINGLE }),
  });
  assert.equal(single.selectedId, null);
  assert.equal(single.candidates[0].evidence.supported, false);
  assert.match(single.candidates[0].evidence.reason, /真实机位非共线核验/);
  assert.ok(single.stats.errors.length >= 1, '声称支持却凑不出非共线双视角必须显式记录');

  const fake = runAssembly(model, grid, {
    repair: [round],
    scoreRoundEvidence: () => ({ supported: true, score: 0.8, reason: 'fake', evidence: ['wall_0', 'ghost'] }),
  });
  assert.equal(fake.selectedId, null);
  assert.equal(fake.candidates[0].evidence.supported, false);
  assert.deepEqual(fake.candidates[0].evidence.evidence, ['wall_0'], '伪 photoId 不得留在证据里');
  assert.ok(fake.stats.errors.some((message) => /凑不出两条非共线/.test(message)));

  const collinear = runAssembly(model, grid, {
    repair: [round],
    scoreRoundEvidence: () => ({ supported: true, score: 0.8, reason: 'collinear', evidence: COLLINEAR }),
  });
  assert.equal(collinear.selectedId, null);
  assert.equal(collinear.candidates[0].evidence.supported, false);
});

test('21-C 圆板拒绝：颜色强反证、缺色不补默认、变体恒不自动、物理无效不调用 A/B', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const round = roundCandidate(model, { color: 0 });

  const conflict = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: supportedA,
    estimateRoundColors: colorsFor(4, { extra: { conflict: { colors: [0, 4], photoIds: ['wall_180'] } } }),
  });
  assert.equal(conflict.selectedId, null, '强反证存在时不得自动采纳');
  assert.equal(conflict.candidates[0].colors.parts[0].supported, false);
  assert.equal(conflict.candidates[0].coloredModel, null);

  const ambiguous = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: supportedA,
    estimateRoundColors: colorsFor(4, { extra: { transparentAmbiguity: true, material: 'unconfirmed' } }),
  });
  assert.equal(ambiguous.selectedId, null, 'B 报透光歧义时不得自动采纳');
  assert.equal(ambiguous.candidates[0].colors.parts[0].supported, false);
  assert.equal(ambiguous.candidates[0].coloredModel, null);

  const missing = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: supportedA,
    estimateRoundColors: colorsFor(0, { supported: false }),
  });
  assert.equal(missing.selectedId, null, '颜色证据不足时整个候选不得被自动采用');
  assert.equal(missing.candidates[0].colors.parts[0].color, null);
  assert.equal(missing.candidates[0].coloredModel, null);
  const addedColors = missing.candidates[0].model.parts
    .filter((p) => addedIdsOf(missing.candidates[0]).has(p.id)).map((p) => p.color);
  assert.deepEqual(addedColors, new Array(8).fill(0), '不得把缺色补成种子色或其他默认色');
  assert.deepEqual(missing.stats.errors, [], '缺色是诚实弃权，不是错回包');

  const variant = runAssembly(model, grid, {
    repair: [variantCandidate(model)], repairSelectedId: 'variant-1', scoreRoundEvidence: supportedA,
  });
  assert.equal(variant.selectedId, null, 'variant 恒不可自动采纳');
  assert.equal(variant.candidates[0].eligible, false);
  assert.ok(variant.stats.errors.some((message) => /variant/.test(message)));

  let aCalls = 0;
  let bCalls = 0;
  const invalid = roundCandidate(model, { valid: { valid: false, reasons: ['overlap'] } });
  const physics = runAssembly(model, grid, {
    repair: [invalid],
    scoreRoundEvidence: (input) => { aCalls++; return supportedA(input); },
    estimateRoundColors: (input) => { bCalls++; return colorsFor(4)(input); },
  });
  assert.equal(physics.selectedId, null);
  assert.equal(physics.candidates[0].eligible, false);
  assert.equal(physics.candidates[0].colors, null);
  assert.equal(physics.candidates[0].evidence.supported, false);
  assert.match(physics.candidates[0].evidence.reason, /physical-invalid-not-scored|未调用/);
  assert.deepEqual([aCalls, bCalls], [0, 0], '物理无效的圆板不得调用 21-A/21-B');
});

test('21-C 圆板拒绝：透明调色板建议色按透光风险拒绝，不生成彩色版本', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const round = roundCandidate(model);
  const result = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: supportedA, estimateRoundColors: colorsFor(36), // 36 = Trans Red（alpha 0.5）
  });
  assert.equal(result.selectedId, null);
  const row = result.candidates[0];
  assert.equal(row.colors.parts[0].supported, true, 'B 本身可支持该颜色');
  assert.equal(row.coloredModel, null, '透明色不得生成彩色版本');
  assert.equal(row.eligible, false);
  assert.match(row.evidence.reason, /透明色风险/);
  assert.ok(CATALOG.colors['36']?.alpha < 1);
});

test('21-C 圆板拒绝：非真实目录色号不生成彩色版本并显式记录', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const round = roundCandidate(model);
  const result = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: supportedA, estimateRoundColors: colorsFor(9999),
  });
  assert.equal(result.selectedId, null);
  assert.equal(result.candidates[0].coloredModel, null);
  assert.ok(result.stats.errors.some((message) => /不是真实目录色号/.test(message)));
});

// ── 4. 预算：两源各 128、不补借、总 256、真实行数含失败 ─────────────────────
test('21-C 预算：128 + 128 = 256 恰好允许，任何一侧 129 直接失败（不截断不补借）', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const shape = shapeCandidate(model);
  const make = (count, prefix) => Array.from({ length: count }, (_, i) => ({ ...shape, id: `${prefix}-${i + 1}` }));

  const full = runAssembly(model, grid, { ordinary: make(ORDINARY_LIMIT, 'ml'), repair: make(REPAIR_LIMIT, 'rp') });
  assertEnvelope(full, model);
  assert.deepEqual([full.stats.ordinary, full.stats.repair, full.stats.attempted], [128, 128, 256]);

  const onlyOrdinary = runAssembly(model, grid, { ordinary: make(ORDINARY_LIMIT, 'ml') });
  assert.deepEqual([onlyOrdinary.stats.ordinary, onlyOrdinary.stats.repair, onlyOrdinary.stats.attempted], [128, 0, 128]);

  const onlyRepair = runAssembly(model, grid, { repair: make(REPAIR_LIMIT, 'rp') });
  assert.deepEqual([onlyRepair.stats.ordinary, onlyRepair.stats.repair], [0, 128], '普通池空不得把额度借给修复池');

  assert.throws(() => runAssembly(model, grid, { ordinary: make(ORDINARY_LIMIT + 1, 'ml') }), /超过固定上限/);
  assert.throws(() => runAssembly(model, grid, { repair: make(REPAIR_LIMIT + 1, 'rp') }), /超过固定上限/);
});

test('21-C 预算：物理失败的真实行也计入 attempted，不计入 valid', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const good = shapeCandidate(model, { id: 'ok-1' });
  const bad = shapeCandidate(model, { id: 'bad-1' });
  bad.physical = { valid: false, reasons: ['overlap'] };
  const result = runAssembly(model, grid, { repair: [good, bad] });
  assertEnvelope(result, model);
  assert.deepEqual([result.stats.attempted, result.stats.valid], [2, 1]);
  assert.equal(result.candidates.find((c) => c.id === 'bad-1').evidence.supported, false);
});

// ── 5. 显式失败：非法选择 / 回调抛错 / 错回包 / 缺依赖 ─────────────────────
test('21-C 显式失败：越界旧选中、回调抛错与错回包都不得伪装成弃权', () => {
  const model = baselineModel();
  const grid = makeGrid(model);

  const ghostOrdinary = runAssembly(model, grid, {
    ordinary: [ordinaryCandidate(model)],
    ordinarySelection: { selectedId: 'ml-404', rows: [] },
  });
  assert.equal(ghostOrdinary.selectedId, null);
  assert.ok(ghostOrdinary.stats.errors.some((message) => /不在普通候选内/.test(message)));

  const ghostRepair = runAssembly(model, grid, { repair: [shapeCandidate(model)], repairSelectedId: 'rp-404' });
  assert.equal(ghostRepair.selectedId, null);
  assert.ok(ghostRepair.stats.errors.some((message) => /不在修复候选内/.test(message)));

  const throwingA = runAssembly(model, grid, {
    repair: [roundCandidate(model)],
    scoreRoundEvidence: () => { throw new Error('boom'); },
  });
  assert.equal(throwingA.selectedId, null);
  assert.ok(throwingA.stats.errors.some((message) => /scoreRoundEvidence 抛错/.test(message)));
  assert.equal(throwingA.candidates[0].evidence.supported, false);
  assert.ok(throwingA.candidates[0].colors, '物理有效圆板仍必须每条新增件一行颜色报告');

  const throwingB = runAssembly(model, grid, {
    repair: [roundCandidate(model)], scoreRoundEvidence: supportedA,
    estimateRoundColors: () => { throw new Error('b-boom'); },
  });
  assert.equal(throwingB.selectedId, null);
  assert.ok(throwingB.stats.errors.some((message) => /estimateRoundColors 抛错/.test(message)));
  const report = throwingB.candidates[0].colors;
  assert.equal(report.parts.length, throwingB.candidates[0].addedIds.length);
  assert.ok(report.parts.every((entry) => entry.color === null && entry.supported === false));

  const malformed = runAssembly(model, grid, {
    repair: [roundCandidate(model)],
    scoreRoundEvidence: () => ({ supported: 'yes', score: Number.NaN, reason: '', evidence: 'nope' }),
  });
  assert.equal(malformed.selectedId, null);
  assert.ok(malformed.stats.errors.length >= 1);

  const badColors = runAssembly(model, grid, {
    repair: [roundCandidate(model)], scoreRoundEvidence: supportedA,
    estimateRoundColors: () => ({ parts: [{ id: 'not-an-added-id', color: 4, confidence: 1, supported: true, reason: 'x', evidence: NONCOLLINEAR }] }),
  });
  assert.equal(badColors.selectedId, null);
  assert.equal(badColors.candidates[0].colors, null);
  assert.ok(badColors.stats.errors.some((message) => /每个新增件恰好一行/.test(message)));

  assert.throws(() => runRoundSearch({ model, catalog: CATALOG, grid, scoreRoundEvidence: supportedA, estimateRoundColors: colorsFor(4) }),
    /index 必须是 buildMultilayerIndex/);
  assert.throws(() => assembleRoundSearch({ model, catalog: CATALOG, grid }), /必须注入/);
  assert.throws(() => assembleRoundSearch({ catalog: CATALOG, grid, scoreRoundEvidence: supportedA, estimateRoundColors: colorsFor(4) }), /缺少有效基线模型/);
});

// ── 6. 真实两源集成：真实物理、稳定、不改入参、预算口径 ─────────────────────
test('21-C 真实两源：真实物理候选 + 合成 A/B，预算/唯一性/差集/稳定性全部成立', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const index = buildMultilayerIndex(CATALOG);
  const snapshot = JSON.stringify(model);

  const run = () => runRoundSearch({
    model, catalog: CATALOG, grid, index,
    scoreRoundEvidence: supportedA, estimateRoundColors: colorsFor(4),
  });
  const first = run();
  const chosen = assertEnvelope(first, model);
  assert.equal(JSON.stringify(model), snapshot, '输入模型必须原样不变');
  assert.equal(first.baseline, model);
  assert.ok(first.stats.ordinary > 0, '真实普通池应当产出候选');
  assert.ok(first.stats.repair > 0, '真实修复池应当产出候选');
  assert.ok(first.stats.ordinary <= ORDINARY_LIMIT && first.stats.repair <= REPAIR_LIMIT);
  assert.equal(first.stats.attempted, first.stats.ordinary + first.stats.repair);
  assert.ok(first.candidates.some((c) => c.kind === 'multilayer'), '普通池应保留 19-C 的 kind');
  assert.ok(first.candidates.some((c) => c.kind === 'round'), '修复池应保留 20-C 的 round 提议');
  assert.ok(first.candidates.filter((c) => c.kind === 'round' && c.physical.valid)
    .every((c) => c.colors && c.colors.parts.length === c.addedIds.length), '物理有效圆板必须逐件颜色报告');
  if (chosen) {
    const report = validate(chosen.coloredModel ?? chosen.model, CATALOG, AUDIT);
    assert.equal(report.ok, true, '选中模型必须通过 validate 双审计');
    assert.equal(report.stats?.connectedComponents, 1);
  }

  const second = run();
  assert.deepEqual(second.candidates.map((c) => c.id), first.candidates.map((c) => c.id), '候选顺序必须稳定');
  assert.deepEqual(second.candidates.map((c) => c.addedIds), first.candidates.map((c) => c.addedIds), '新增件 id 必须稳定');
  assert.equal(second.selectedId, first.selectedId, '选择必须稳定');
  assert.deepEqual(second.stats, first.stats);
});

// ── 7. 输入不可变 ───────────────────────────────────────────────────────────
test('21-C 输入不可变：冻结模型/候选/网格后仍能跑完，且回包引用入参基线', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const shape = shapeCandidate(model);
  const round = roundCandidate(model);
  const ordinary = ordinaryCandidate(model);
  const ordinarySelection = { selectedId: 'ml-1', rows: [{ id: 'ml-1', eligible: true, score: 0.3, reason: 'frozen' }] };
  const before = {
    grid: Array.from(grid.data),
    model: JSON.stringify(model),
    shape: JSON.stringify(shape),
    round: JSON.stringify(round),
    ordinary: JSON.stringify(ordinary),
    selection: JSON.stringify(ordinarySelection),
  };
  deepFreeze(model);
  deepFreeze(shape);
  deepFreeze(round);
  deepFreeze(ordinary);
  deepFreeze(ordinarySelection);

  const result = runAssembly(model, grid, {
    ordinary: [ordinary], ordinarySelection, repair: [shape, round], repairSelectedId: 'shape-1',
    scoreRoundEvidence: supportedA, estimateRoundColors: colorsFor(4),
  });
  assertEnvelope(result, model);
  assert.equal(result.selectedId, 'ml-1');
  assert.equal(JSON.stringify(model), before.model);
  assert.equal(JSON.stringify(shape), before.shape);
  assert.equal(JSON.stringify(round), before.round);
  assert.equal(JSON.stringify(ordinary), before.ordinary);
  assert.equal(JSON.stringify(ordinarySelection), before.selection);
  assert.equal(result.baseline, model);
  assert.deepEqual(Array.from(grid.data), before.grid, '输入网格不得被改写');
});

// ── 8. 21-A/21-B 的逐视角诊断：views 原样保留、强反证独立核对、错回包显式失败 ────
const SUPPORT_VIEWS = [
  { photoId: 'wall_0', dir: [0, 0, 1], state: 'supports', reason: 'corner-empty', measured: 4, support: 4, contra: 0 },
  { photoId: 'wall_90', dir: [1, 0, 0], state: 'supports', reason: 'corner-empty', measured: 3, support: 3, contra: 0 },
];
const CONTRA_VIEWS = [
  { photoId: 'wall_0', dir: [0, 0, 1], state: 'contradicts', reason: 'corner-filled', measured: 3, support: 0, contra: 3 },
];

test('21-C 诊断保留：21-A 的 views 原样保留（采纳与拒绝都保留），且不改写入参回包', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const round = roundCandidate(model);

  const rejectReply = { supported: false, score: 0, reason: 'silhouette-mismatch', evidence: [], views: CONTRA_VIEWS };
  deepFreeze(rejectReply);
  const rejectSnapshot = JSON.stringify(rejectReply);
  const rejected = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: () => rejectReply, estimateRoundColors: colorsFor(4),
  });
  const rejectedRow = rejected.candidates[0];
  assert.deepEqual(rejectedRow.evidence.views, CONTRA_VIEWS, '拒绝时也必须保留 21-A 的 views');
  assert.equal(rejectedRow.evidence.supported, false);
  assert.match(rejectedRow.evidence.reason, /silhouette-mismatch/);
  assert.deepEqual(rejected.stats.errors, [], '真实 supported=false 且有反证是正常拒绝，不是错回包');
  assert.equal(JSON.stringify(rejectReply), rejectSnapshot, '不得修改 21-A 入参回包');

  const acceptReply = {
    supported: true, score: 0.8, reason: 'supported', evidence: NONCOLLINEAR, views: SUPPORT_VIEWS,
  };
  deepFreeze(acceptReply);
  const acceptSnapshot = JSON.stringify(acceptReply);
  const accepted = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: () => acceptReply, estimateRoundColors: colorsFor(4),
  });
  assert.deepEqual(accepted.candidates[0].evidence.views, SUPPORT_VIEWS, '采纳时同样保留全部视角诊断');
  assert.equal(accepted.selectedId, 'round-1');
  assert.equal(JSON.stringify(acceptReply), acceptSnapshot, '不得修改 21-A 入参回包');

  const noViews = runAssembly(model, grid, {
    repair: [round],
    scoreRoundEvidence: () => ({ supported: true, score: 0.8, reason: 'supported', evidence: NONCOLLINEAR }),
  });
  assert.equal(noViews.candidates[0].evidence.views, undefined, '没给 views 就不伪造');
});

test('21-C 强反证：几何顶层 supported=true 遇视角 state=contradicts 明示拒绝，不得采纳', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const round = roundCandidate(model);
  const contradictory = {
    supported: true, score: 0.9, reason: 'claimed-support', evidence: NONCOLLINEAR, views: CONTRA_VIEWS,
  };
  deepFreeze(contradictory);
  const result = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: () => contradictory, estimateRoundColors: colorsFor(4),
  });
  const row = result.candidates[0];
  assert.equal(result.selectedId, null, '有视角级强反证时不得采纳');
  assert.equal(row.eligible, false);
  assert.equal(row.evidence.supported, false);
  assert.equal(row.evidence.score, 0);
  assert.match(row.evidence.reason, /自相矛盾/);
  assert.deepEqual(row.evidence.views, CONTRA_VIEWS);
  assert.ok(result.stats.errors.some((message) => /自相矛盾/.test(message)), '自相矛盾的回包必须显式记错');

  const honestReject = {
    supported: false, score: 0, reason: 'silhouette-mismatch', evidence: [], views: CONTRA_VIEWS,
  };
  const honest = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: () => honestReject, estimateRoundColors: colorsFor(4),
  });
  assert.equal(honest.selectedId, null);
  assert.equal(honest.candidates[0].evidence.supported, false);
  assert.match(honest.candidates[0].evidence.reason, /几何反证/);
  assert.deepEqual(honest.stats.errors, [], '真实拒绝（supported=false 且有反证）不是错回包');
});

test('21-C 强反证：逐件颜色自行核对 views 里的 contradicts，不得凭顶层 supported=true 建彩色版本', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const round = roundCandidate(model);

  const contradictoryColors = (input) => ({
    parts: input.candidate.addedIds.map((id, index) => ({
      id, color: 4, confidence: 0.9, supported: true, reason: 'claimed-color', evidence: NONCOLLINEAR,
      views: index === 0 ? CONTRA_VIEWS : SUPPORT_VIEWS,
    })),
  });
  const result = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: supportedA, estimateRoundColors: contradictoryColors,
  });
  const row = result.candidates[0];
  assert.equal(result.selectedId, null, '有颜色强反证时不得自动采纳');
  assert.equal(row.eligible, false);
  assert.equal(row.coloredModel, null, '不得创建与强反证冲突的彩色版本');
  assert.equal(row.colors.parts[0].supported, false);
  assert.equal(row.colors.parts[1].supported, true, '逐件判定，不能被别的件连坐');
  assert.deepEqual(row.colors.parts[0].views, CONTRA_VIEWS, '逐件颜色也必须保留 21-B 的 views');
  assert.deepEqual(row.colors.parts[1].views, SUPPORT_VIEWS);
  assert.ok(result.stats.errors.some((message) => /颜色回包自相矛盾/.test(message)));

  const honestColors = (input) => ({
    parts: input.candidate.addedIds.map((id, index) => ({
      id, color: index === 0 ? null : 4, confidence: index === 0 ? 0 : 0.9,
      supported: index !== 0, reason: index === 0 ? 'strong-opposition' : 'synthetic-color',
      evidence: index === 0 ? [] : NONCOLLINEAR, views: index === 0 ? CONTRA_VIEWS : SUPPORT_VIEWS,
    })),
  });
  const honest = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: supportedA, estimateRoundColors: honestColors,
  });
  assert.equal(honest.selectedId, null, '有件缺色时整个候选不得自动采用');
  assert.equal(honest.candidates[0].colors.parts[0].supported, false);
  assert.match(honest.candidates[0].colors.parts[0].reason, /颜色反证/);
  assert.deepEqual(honest.stats.errors, [], '真实颜色拒绝不是错回包');
});

test('21-C 错回包：缺布尔值/色号字段或 view-error 异常都记入 stats.errors，不当普通无证据', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const round = roundCandidate(model);

  const missingBoolean = runAssembly(model, grid, {
    repair: [round],
    scoreRoundEvidence: () => ({ score: 0.5, reason: 'no-boolean', evidence: NONCOLLINEAR, views: SUPPORT_VIEWS }),
  });
  assert.equal(missingBoolean.selectedId, null);
  assert.equal(missingBoolean.candidates[0].evidence.supported, false);
  assert.match(missingBoolean.candidates[0].evidence.reason, /supported 必须是布尔值/);
  assert.deepEqual(missingBoolean.candidates[0].evidence.views, SUPPORT_VIEWS, '字段非法时仍保留 views');
  assert.ok(missingBoolean.stats.errors.some((message) => /supported 必须是布尔值/.test(message)));

  const missingColor = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: supportedA,
    estimateRoundColors: (input) => ({
      parts: input.candidate.addedIds.map((id) => ({
        id, confidence: 0.9, supported: true, reason: 'no-color-field', evidence: NONCOLLINEAR, views: SUPPORT_VIEWS,
      })),
    }),
  });
  assert.equal(missingColor.selectedId, null);
  assert.equal(missingColor.candidates[0].coloredModel, null, '缺色号字段不得补默认');
  assert.equal(missingColor.candidates[0].colors.parts[0].color, null);
  assert.ok(missingColor.stats.errors.some((message) => /缺少 color 色号字段/.test(message)));

  const badBoolean = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: supportedA,
    estimateRoundColors: (input) => ({
      parts: input.candidate.addedIds.map((id) => ({
        id, color: 4, confidence: 0.9, supported: 'yes', reason: 'string-supported', evidence: NONCOLLINEAR,
      })),
    }),
  });
  assert.equal(badBoolean.selectedId, null);
  assert.ok(badBoolean.stats.errors.some((message) => /的 supported 必须是布尔值/.test(message)));

  const viewError = runAssembly(model, grid, {
    repair: [round], scoreRoundEvidence: supportedA,
    estimateRoundColors: (input) => ({
      parts: input.candidate.addedIds.map((id, index) => ({
        id, color: 4, confidence: 0.9, supported: false,
        reason: index === 0 ? 'per-view-failed' : 'synthetic-color',
        evidence: [], views: [
          { photoId: 'wall_0', state: 'unusable', reason: 'view-error: boom' },
          ...SUPPORT_VIEWS,
        ],
      })),
    }),
  });
  assert.equal(viewError.selectedId, null);
  assert.ok(viewError.stats.errors.some((message) => /视角异常：view-error: boom/.test(message)),
    'viewport 抛错不是普通无证据');
  assert.ok(viewError.candidates[0].colors.parts[0].views.some((v) => /view-error/.test(v.reason)),
    '视角异常本身仍保留在诊断里');
});

test('21-C 真实单轮模块：真实候选行完整保留 21-A/21-B 的 views（含拒绝），预算与阈值不变', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const index = buildMultilayerIndex(CATALOG);
  const replyViews = SUPPORT_VIEWS;
  const aReply = { supported: true, score: 0.9, reason: 'synthetic-real-support', evidence: NONCOLLINEAR, views: replyViews };
  deepFreeze(aReply);
  const snapshot = JSON.stringify(aReply);
  const result = runRoundSearch({
    model, catalog: CATALOG, grid, index,
    scoreRoundEvidence: () => aReply,
    estimateRoundColors: colorsFor(4, { extra: { views: SUPPORT_VIEWS, material: 'unconfirmed' } }),
  });
  assertEnvelope(result, model);
  const rounds = result.candidates.filter((c) => c.kind === 'round');
  assert.ok(rounds.length > 0);
  for (const row of rounds) {
    if (!row.physical.valid) {
      assert.equal(row.evidence.views, undefined, '物理无效圆板不调用 21-A，不得伪造 views');
      continue;
    }
    assert.deepEqual(row.evidence.views, replyViews, '真实单轮模块必须保留 21-A 的 views');
    assert.deepEqual(row.colors.parts[0].views, SUPPORT_VIEWS, '真实单轮模块必须保留 21-B 的逐件 views');
    assert.equal(row.colors.parts.length, row.addedIds.length);
  }
  assert.equal(JSON.stringify(aReply), snapshot, '真实单轮调用不得修改 21-A 入参');
  assert.deepEqual(result.stats.errors, []);
  assert.equal(result.stats.attempted, result.stats.ordinary + result.stats.repair);
  assert.ok(result.stats.ordinary <= ORDINARY_LIMIT && result.stats.repair <= REPAIR_LIMIT);
});
