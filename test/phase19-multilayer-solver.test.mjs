// Phase 19-A：跨层多件局部重铺求解器单元测试（纯合成控制，零真值/参考依赖）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { partBoxes } from '../src/core/collision/boxes.js';
import { validate } from '../src/core/core.js';
import { rotatedSize } from '../src/core/geom/transforms.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { plainShapes } from '../src/core/convert/choices/local-search.js';
import { compareLocalParts } from '../tools/local-part-truth.mjs';
import { generateMultilayerCandidates, traceMultilayerSearch } from '../tools/multilayer-solver.mjs';
import { CATALOG as catalog, cellsOf } from './helpers/structure-fixture.mjs';

const AUDIT = { seamAudit: true, motionAudit: true };

/** 构造独立可注入的 19-C 同构普通砖板索引（零并行文件依赖）。 */
function makePlainIndex(cat, filter = null) {
  const variants = [];
  for (const s of plainShapes(cat).values()) {
    if (s.kind !== 'brick' && s.kind !== 'plate') continue;
    for (const rot of s.sx === s.sz ? [0] : [0, 90]) {
      const [w, d] = rot ? [s.sz, s.sx] : [s.sx, s.sz];
      const v = { part: s.id, rot, w, d, h: s.h, kind: s.kind };
      if (!filter || filter(v)) variants.push(v);
    }
  }
  variants.sort((a, b) => (a.part < b.part ? -1 : a.part > b.part ? 1 : a.rot - b.rot));
  return {
    variants,
    at({ x, y, z, cells }) {
      const out = [];
      for (const v of variants) {
        let ok = true;
        for (let dy = 0; dy < v.h && ok; dy++) {
          for (let dz = 0; dz < v.d && ok; dz++) {
            for (let dx = 0; dx < v.w && ok; dx++) {
              if (!cells.has(`${x + dx},${y + dy},${z + dz}`)) ok = false;
            }
          }
        }
        if (ok) out.push(v);
      }
      return out;
    },
  };
}

const INDEX = makePlainIndex(catalog);

function makeGrid(parts, dims) {
  const grid = new VoxelGrid(dims);
  for (const p of parts) {
    for (const [x, y, z] of cellsOf(p)) {
      if (grid.inBounds(x, y, z)) grid.set(x, y, z, 1);
    }
  }
  return grid;
}

function voxelColorMap(model) {
  const map = new Map();
  for (const p of model.parts) {
    for (const [x, y, z] of cellsOf(p)) {
      const k = `${x},${y},${z}`;
      assert.equal(map.has(k), false, `体素 ${k} 不得重叠`);
      map.set(k, p.color);
    }
  }
  return map;
}

function canonicalPartKey(p) {
  const def = catalog.parts[p.part];
  const [w, d] = rotatedSize(def, p.rot ?? 0);
  return `${p.part}|${w}x${d}x${def.h}|${p.at.join(',')}|${p.color}`;
}

function assertInvariants(baseline, { candidates, stats }, { maxLimit = 256 } = {}) {
  assert.ok(Array.isArray(candidates));
  assert.ok(candidates.length <= maxLimit);
  assert.equal(stats.attempted, candidates.length);
  assert.equal(stats.valid + stats.invalid, candidates.length);
  assert.ok(Array.isArray(stats.limitations) && stats.limitations.length > 0);
  const baseById = new Map(baseline.parts.map((p) => [p.id, p]));
  const baseVoxels = voxelColorMap(baseline);
  const seenIds = new Set();
  const seenEdits = new Set();

  for (const cand of candidates) {
    assert.equal(typeof cand.id, 'string');
    assert.ok(cand.id.length > 0 && !seenIds.has(cand.id), `候选 id 重复：${cand.id}`);
    seenIds.add(cand.id);
    assert.equal(cand.kind, 'multilayer');
    assert.equal(typeof cand.crossLayer, 'boolean');
    assert.equal(typeof cand.physical?.valid, 'boolean');
    assert.ok(Array.isArray(cand.physical?.reasons));
    assert.equal(cand.physical.reasons.length === 0, cand.physical.valid);
    assert.ok(cand.removedIds.length > 0, '不允许空改动候选');
    assert.ok(cand.addedIds.length > 0, '不允许无新增件候选');

    const afterById = new Map(cand.model.parts.map((p) => [p.id, p]));
    assert.equal(afterById.size, cand.model.parts.length, '模型内件 id 不得重复');

    // 未改件对象内容与标识必须原样保留
    for (const [id, beforePart] of baseById) {
      if (cand.removedIds.includes(id)) {
        assert.equal(afterById.has(id), false);
      } else {
        assert.deepEqual(afterById.get(id), beforePart);
      }
    }
    for (const id of cand.addedIds) {
      assert.equal(baseById.has(id), false, `新增件 id ${id} 与基线冲突`);
      assert.equal(afterById.has(id), true);
    }

    // 剔除完全相同件 + 无实质重复方案
    const removedKeys = new Set(cand.removedIds.map((id) => canonicalPartKey(baseById.get(id))));
    const addedKeys = cand.addedIds.map((id) => canonicalPartKey(afterById.get(id)));
    for (const k of addedKeys) {
      assert.equal(removedKeys.has(k), false, `发现未真正变化的完全相同件：${k}`);
    }
    const editSig = `${cand.removedIds.slice().sort().join(',')}|${addedKeys.slice().sort().join(';')}`;
    assert.equal(seenEdits.has(editSig), false, `发现实质重复方案：${editSig}`);
    seenEdits.add(editSig);

    // 逐体素保持占据与颜色
    assert.deepEqual(voxelColorMap(cand.model), baseVoxels);

    // 有效候选必须独立通过 validate 双审计且单连通
    if (cand.physical.valid) {
      const rep = validate(cand.model, catalog, AUDIT);
      assert.equal(rep.ok, true, `${cand.id} 声称有效但 validate 失败`);
      assert.equal(rep.stats.connectedComponents, 1, `${cand.id} 非单连通`);
      for (const code of ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion', 'hinge-overconstrained', 'mech-collision']) {
        assert.equal(rep.warnings.some((w) => w.code === code), false, `${cand.id} 触发了 ${code}`);
      }
    }
  }
}

test('两层多件交错改铺正控：产出真实跨层多件有效候选与同层错缝候选，并兼容 local-part-truth', () => {
  const parts = [
    { id: 'b1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'b2', part: '3003', color: 4, at: [4, 0, 0], rot: 0, step: 1 },
    { id: 't1', part: '3003', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    { id: 't2', part: '3001', color: 4, at: [2, 3, 0], rot: 0, step: 2 },
  ];
  const model = { format: 'brickbuild', parts };
  const grid = makeGrid(parts, { xStuds: 6, zStuds: 2, yPlates: 6 });
  const res = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 128 });
  assertInvariants(model, res, { maxLimit: 128 });

  // 必须存在「真两层多件跨原砖缝（y=3）」且物理有效的正控候选，而非仅单砖拆三板
  const crossSeamMulti = res.candidates.filter((c) => {
    if (!c.physical.valid || !c.crossLayer || c.removedIds.length < 2) return false;
    const added = c.model.parts.filter((p) => c.addedIds.includes(p.id));
    return added.some((p) => catalog.parts[p.part].h === 3 && p.at[1] < 3 && p.at[1] + 3 > 3);
  });
  assert.ok(crossSeamMulti.length >= 2, `期望至少 2 个跨 y=3 砖缝的多件有效候选，实际 ${crossSeamMulti.length}`);

  // 同时存在非跨层（crossLayer=false）的多件有效改铺
  const sameLayerMulti = res.candidates.filter((c) => c.physical.valid && !c.crossLayer && c.removedIds.length >= 2);
  assert.ok(sameLayerMulti.length >= 1, '期望存在同层多件重铺有效候选');
  assert.equal(res.stats.crossLayer, res.candidates.filter((c) => c.crossLayer).length);
  assert.equal(res.stats.validCrossLayer, res.candidates.filter((c) => c.physical.valid && c.crossLayer).length);

  // 兼容 tools/local-part-truth.mjs 的 compareLocalParts（使用合成目标模型，不读任何仓库参考）
  const syntheticTruth = crossSeamMulti[0].model;
  const cmp = compareLocalParts({
    replay: { baseline: model, candidates: res.candidates },
    truth: syntheticTruth,
    catalog,
    dims: { xStuds: 6, zStuds: 2, yPlates: 6 },
  });
  assert.equal(cmp.rows.length, res.candidates.length);
  const hit = cmp.rows.find((r) => r.id === crossSeamMulti[0].id);
  assert.equal(hit?.allAddedExact, true);
});

test('砖板双向互换：三层叠板合并为砖 + 单砖拆板 + 砖板上下换位（均 crossLayer=true 且物理有效）', () => {
  // 3 片 2x4 板叠放 + 顶部 1 块 2x4 砖：既支持三板合一砖，也支持砖板互换跨层
  const parts = [
    { id: 'p0', part: '3020', color: 14, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'p1', part: '3020', color: 14, at: [0, 1, 0], rot: 0, step: 1 },
    { id: 'p2', part: '3020', color: 14, at: [0, 2, 0], rot: 0, step: 1 },
    { id: 'b3', part: '3001', color: 14, at: [0, 3, 0], rot: 0, step: 2 },
  ];
  const model = { format: 'brickbuild', parts };
  const grid = makeGrid(parts, { xStuds: 4, zStuds: 2, yPlates: 6 });
  const res = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 128 });
  assertInvariants(model, res, { maxLimit: 128 });

  // 1) 三片板合并成一块 3001 砖
  const platesToBrick = res.candidates.find((c) => c.physical.valid && c.crossLayer
    && c.removedIds.length === 3
    && ['p0', 'p1', 'p2'].every((id) => c.removedIds.includes(id))
    && c.addedIds.length === 1
    && c.model.parts.find((p) => p.id === c.addedIds[0])?.part === '3001');
  assert.ok(platesToBrick, '应支持三层叠板合并为一块标准砖');

  // 2) 单砖拆成三片板
  const brickToPlates = res.candidates.find((c) => c.physical.valid && c.crossLayer
    && c.removedIds.length === 1 && c.removedIds[0] === 'b3'
    && c.addedIds.length === 3
    && c.addedIds.every((id) => c.model.parts.find((p) => p.id === id)?.part === '3020'));
  assert.ok(brickToPlates, '应支持单砖拆分为三片板');

  // 3) 砖板上下换位：底层板+跨缝砖（y=1..4 或 y=2..5）
  const swapped = res.candidates.find((c) => {
    if (!c.physical.valid || !c.crossLayer) return false;
    const added = c.model.parts.filter((p) => c.addedIds.includes(p.id));
    return added.some((p) => catalog.parts[p.part].kind === 'brick' && (p.at[1] === 1 || p.at[1] === 2));
  });
  assert.ok(swapped, '应支持砖板跨原 y=3 砖缝换位');
});

test('断连、单凸点悬臂与双审计反例：无效候选完整保留并给出准确拒绝原因', () => {
  // 案例 A：独立 2x4 砖，拆分必导致 disconnected
  const solo = { format: 'brickbuild', parts: [{ id: 'only', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 }] };
  const soloGrid = makeGrid(solo.parts, { xStuds: 4, zStuds: 2, yPlates: 3 });
  const resSolo = generateMultilayerCandidates({ model: solo, catalog, grid: soloGrid, index: INDEX, limit: 64 });
  assertInvariants(solo, resSolo, { maxLimit: 64 });
  assert.ok(resSolo.candidates.some((c) => !c.physical.valid && c.physical.reasons.includes('disconnected')),
    '拆散独立砖必须标记为 disconnected 并保留完整候选');
  assert.ok(resSolo.candidates.some((c) => c.physical.valid && c.crossLayer),
    '同砖拆三片叠板仍单连通且物理有效');

  // 案例 B：单凸点悬臂反例（与 phase18-candidate-replay 同构）
  const cantParts = [
    { id: 'base', part: '3010', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'mid', part: '3010', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    { id: 'tip', part: '3622', color: 4, at: [3, 6, 0], rot: 0, step: 3 },
  ];
  const cantModel = { format: 'brickbuild', parts: cantParts };
  const cantGrid = makeGrid(cantParts, { xStuds: 6, zStuds: 1, yPlates: 9 });
  const resCant = generateMultilayerCandidates({ model: cantModel, catalog, grid: cantGrid, index: INDEX, limit: 128 });
  assertInvariants(cantModel, resCant, { maxLimit: 128 });
  const cantRejected = resCant.candidates.find((c) => !c.physical.valid && c.physical.reasons.includes('cantilever-single-stud'));
  assert.ok(cantRejected, '触发 cantilever-single-stud 的候选必须被判无效并标明原因');
  const rep = validate(cantRejected.model, catalog, AUDIT);
  assert.ok(rep.warnings.some((w) => w.code === 'cantilever-single-stud'));
});

test('锁定、特殊件与引用保护反例：confirmed/未知字段/特殊件/被引用件绝不被改动', () => {
  const parts = [
    { id: 'free1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'free2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    { id: 'confirmed1', part: '3003', color: 4, at: [4, 0, 0], rot: 0, step: 1, status: 'confirmed' },
    { id: 'customLock', part: '3003', color: 4, at: [4, 3, 0], rot: 0, step: 2, locked: true },
    { id: 'tileTop', part: '3068b', color: 4, at: [0, 6, 0], rot: 0, step: 3 },
    // refTarget (2x4 砖 @ [2,6,0]) 桥接 x=2..6 使基线单连通且无通缝，同时被 steps[].parts 引用而受保护
    { id: 'refTarget', part: '3001', color: 4, at: [2, 6, 0], rot: 0, step: 3 },
  ];
  const model = {
    format: 'brickbuild',
    parts,
    steps: [
      { n: 1, title: 's1' },
      { n: 2, title: 's2' },
      { n: 3, title: 's3', parts: ['refTarget'] },
    ],
  };
  const baseAudit = validate(model, catalog, AUDIT);
  assert.equal(baseAudit.ok, true);
  assert.equal(baseAudit.stats.connectedComponents, 1);
  const grid = makeGrid(parts, { xStuds: 6, zStuds: 2, yPlates: 9 });
  const res = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 128 });
  assertInvariants(model, res, { maxLimit: 128 });
  assert.ok(res.candidates.length > 0);
  const forbidden = new Set(['confirmed1', 'customLock', 'tileTop', 'refTarget']);
  for (const c of res.candidates) {
    for (const rid of c.removedIds) {
      assert.equal(forbidden.has(rid), false, `受保护件 ${rid} 不得出现在 removedIds 中`);
    }
  }
  assert.ok(res.stats.protectedParts >= 3);
});

test('颜色与逐格守恒反例：双色多层墙严禁跨色合并，所有候选逐体素保持颜色与占据', () => {
  const parts = [
    { id: 'r1', part: '3004', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'b1', part: '3004', color: 1, at: [2, 0, 0], rot: 0, step: 1 },
    { id: 'r2', part: '3004', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    { id: 'b2', part: '3004', color: 1, at: [2, 3, 0], rot: 0, step: 2 },
    // 顶部红色桥接横跨红蓝两柱，确保基线单连通无通缝
    { id: 'cap', part: '3010', color: 15, at: [0, 6, 0], rot: 0, step: 3 },
  ];
  const model = { format: 'brickbuild', parts };
  assert.equal(validate(model, catalog, AUDIT).ok, true);
  const grid = makeGrid(parts, { xStuds: 4, zStuds: 1, yPlates: 9 });
  const res = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 128 });
  assertInvariants(model, res, { maxLimit: 128 });
  assert.ok(res.candidates.length > 0);
  // 没有任何候选能同时移走红件和蓝件并跨色覆盖
  for (const c of res.candidates) {
    const colors = new Set(c.removedIds.map((id) => parts.find((p) => p.id === id).color));
    assert.equal(colors.size, 1, '同色局部区域不得跨色合并');
  }
});

test('外部接触守恒反例：避开外部接口的跨层重铺有效，破坏中孔外部扣合者必判 external-contacts-changed', () => {
  // 案例 A：避开外部锁定件 extLock（坐落于 y=3）的 L 形跨层重铺
  const parts = [
    { id: 'freeLow', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'freeHigh', part: '3003', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    { id: 'extLock', part: '3003', color: 4, at: [2, 3, 0], rot: 0, step: 2, status: 'confirmed' },
    { id: 'extCap', part: '3001', color: 4, at: [0, 6, 0], rot: 0, step: 3, status: 'confirmed' },
  ];
  const model = { format: 'brickbuild', parts };
  assert.equal(validate(model, catalog, AUDIT).ok, true);
  const grid = makeGrid(parts, { xStuds: 4, zStuds: 2, yPlates: 9 });
  const res = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 128 });
  assertInvariants(model, res, { maxLimit: 128 });
  const validCross = res.candidates.filter((c) => {
    if (!c.physical.valid || !c.crossLayer) return false;
    const added = c.model.parts.filter((p) => c.addedIds.includes(p.id));
    return added.some((p) => catalog.parts[p.part].h === 3 && (p.at[1] === 1 || p.at[1] === 2));
  });
  assert.ok(validCross.length >= 1, '避开外部接口的跨层重铺应保持外部接触并物理有效');
  for (const c of res.candidates) {
    assert.equal(c.removedIds.includes('extLock'), false);
    assert.equal(c.removedIds.includes('extCap'), false);
  }

  // 案例 B：外部 2x2 中凸点跳板（87580，中心凸点在 [1,1,1]）托住上层 2x2 砖（3003，中心底管在 [1,1,1]）：
  // 将 3003 拆成两根 1x2 砖（3004）会丢失 [1,1,1] 外部中凸点扣合 → 必须判 external-contacts-changed；
  // 改铺为三片 2x2 板（3022）则保留 [1,1,1] 底管扣合 → 物理有效。
  const jumperParts = [
    { id: 'jumper', part: '87580', color: 15, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'topBrick', part: '3003', color: 4, at: [0, 1, 0], rot: 0, step: 2 },
  ];
  const jumperModel = { format: 'brickbuild', parts: jumperParts };
  const jAudit = validate(jumperModel, catalog, AUDIT);
  assert.equal(jAudit.ok, true);
  assert.equal(jAudit.stats.connectedComponents, 1);
  const jGrid = makeGrid(jumperParts, { xStuds: 2, zStuds: 2, yPlates: 4 });
  const jRes = generateMultilayerCandidates({ model: jumperModel, catalog, grid: jGrid, index: INDEX, limit: 64 });
  assertInvariants(jumperModel, jRes, { maxLimit: 64 });
  const lostContact = jRes.candidates.find((c) => !c.physical.valid
    && c.physical.reasons.includes('external-contacts-changed'));
  assert.ok(lostContact, '丢失外部中凸点扣合的方案必须被判 external-contacts-changed');
  const keptContact = jRes.candidates.find((c) => c.physical.valid && c.crossLayer);
  assert.ok(keptContact, '保留外部中凸点扣合的 2x2 板叠放方案应物理有效');
});

test('3D 告警回映射（step-order）：允许保留原违序，拒绝拆出更多违序件，跳过已占用 local-1', () => {
  const parts = [
    { id: 'local-1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 2 },
    { id: 'upper', part: '3001', color: 4, at: [0, 3, 0], rot: 0, step: 1 },
  ];
  const model = { format: 'brickbuild', parts };
  const baseAudit = validate(model, catalog, AUDIT);
  assert.deepEqual(baseAudit.warnings.map((w) => w.code), ['step-order']);

  const grid = makeGrid(parts, { xStuds: 4, zStuds: 2, yPlates: 6 });
  const res = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 64 });
  assertInvariants(model, res, { maxLimit: 64 });

  // 所有新增件必须跳过已占用的 local-1
  for (const c of res.candidates) {
    assert.equal(c.addedIds.includes('local-1'), false);
    assert.equal(c.addedIds[0], 'local-2');
  }
  // 仅拆底层 local-1 为 3 片板（step=2），原 upper（step=1）违序不变 → 有效
  const splitBottom = res.candidates.find((c) => c.removedIds.length === 1 && c.removedIds[0] === 'local-1'
    && c.addedIds.length === 3 && c.crossLayer);
  assert.ok(splitBottom && splitBottom.physical.valid, '仅拆底层不应破坏原有 step-order 判定');

  // 拆顶层 upper 为多件（step=1）会新增 step-order 违序件 → 必须被判无效（new-warning）
  const splitUpper = res.candidates.find((c) => c.removedIds.length === 1 && c.removedIds[0] === 'upper'
    && c.addedIds.length >= 2);
  assert.ok(splitUpper, '应生成拆分 upper 的候选用于检验回映射');
  assert.equal(splitUpper.physical.valid, false);
  assert.ok(splitUpper.physical.reasons.includes('new-warning'));
});

test('预算上限、>256 截断、跨区域公平性、去重、rot 等价、确定性与不改输入', () => {
  // 带 rot=180 / rot=270 的两层墙，验证等价旋转件不会被误判为新方案
  const parts = [
    { id: 'b1', part: '3001', color: 4, at: [0, 0, 0], rot: 180, step: 1 },
    { id: 'b2', part: '3003', color: 4, at: [4, 0, 0], rot: 270, step: 1 },
    { id: 't1', part: '3003', color: 4, at: [0, 3, 0], rot: 90, step: 2 },
    { id: 't2', part: '3001', color: 4, at: [2, 3, 0], rot: 180, step: 2 },
  ];
  const model = { format: 'brickbuild', parts };
  const grid = makeGrid(parts, { xStuds: 6, zStuds: 2, yPlates: 6 });

  // 输入不可变快照
  const snapModel = structuredClone(model);
  const snapGridData = Array.from(grid.data);
  const snapVariants = structuredClone(INDEX.variants);

  // 1) 小预算截断 + 跨区域公平访问
  const small = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 6 });
  assertInvariants(model, small, { maxLimit: 6 });
  assert.equal(small.candidates.length, 6);
  assert.equal(small.stats.limit, 6);
  assert.equal(small.stats.budgetTruncated, true);
  assert.equal(small.stats.limitReached, true);
  assert.ok(small.stats.regionsVisited >= 4, '小预算下应跨多个区域公平分配尝试');

  // 2) 确定性：同输入两次结果逐字段相等
  const small2 = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 6 });
  assert.deepEqual(small2, small);

  // 3) 超过 256 硬上限会被截断为 256 并显式写入 limitations
  const capped = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 999 });
  assertInvariants(model, capped, { maxLimit: 256 });
  assert.equal(capped.stats.limit, 256);
  assert.ok(capped.candidates.length <= 256);
  assert.ok(capped.stats.limitations.some((s) => s.includes('256')));

  // 4) limit=0 诚实返回空并标记预算截断
  const zero = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 0 });
  assert.equal(zero.candidates.length, 0);
  assert.equal(zero.stats.attempted, 0);
  assert.equal(zero.stats.budgetTruncated, true);

  // 5) 输入未被任何修改
  assert.deepEqual(model, snapModel);
  assert.deepEqual(Array.from(grid.data), snapGridData);
  assert.deepEqual(INDEX.variants, snapVariants);
});

test('非法输入与不安全基线诚实拒绝（不改写基线、不跳过校验）', () => {
  const bad1 = generateMultilayerCandidates({});
  assert.equal(bad1.candidates.length, 0);
  assert.equal(bad1.stats.baselineUsable, false);
  assert.equal(bad1.stats.rejected['input-invalid'], 1);

  const badLimit = generateMultilayerCandidates({
    model: { format: 'brickbuild', parts: [{ id: 'a', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 }] },
    catalog,
    grid: makeGrid([{ id: 'a', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 }], { xStuds: 4, zStuds: 2, yPlates: 3 }),
    index: INDEX,
    limit: -1,
  });
  assert.equal(badLimit.candidates.length, 0);
  assert.equal(badLimit.stats.rejected['input-invalid'], 1);

  // 不连通基线：不得改写基线或跳过检查
  const brokenParts = [
    { id: 'a', part: '3004', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'b', part: '3004', color: 4, at: [4, 0, 0], rot: 0, step: 1 },
  ];
  const brokenModel = { format: 'brickbuild', parts: brokenParts };
  const brokenGrid = makeGrid(brokenParts, { xStuds: 6, zStuds: 1, yPlates: 3 });
  const badBase = generateMultilayerCandidates({ model: brokenModel, catalog, grid: brokenGrid, index: INDEX });
  assert.equal(badBase.candidates.length, 0);
  assert.equal(badBase.stats.baselineUsable, false);
  assert.equal(badBase.stats.rejected['baseline-unsafe'], 1);
});

/** 独立按 partBoxes 单盒整数坐标复算固定候选签名，供 trace 一一对应核对。 */
function expectedSignature(cand) {
  const byId = new Map(cand.model.parts.map((p) => [p.id, p]));
  const addedKeys = cand.addedIds.map((id) => {
    const p = byId.get(id);
    const boxes = partBoxes(p, catalog.parts[p.part]);
    assert.equal(boxes.length, 1);
    const [b] = boxes;
    return JSON.stringify([p.part, b.x0, b.y0, b.z0, b.x1, b.y1, b.z1, p.color]);
  }).sort();
  return JSON.stringify([cand.removedIds.slice().sort(), addedKeys]);
}

function fourLayerWallFixture() {
  // 6x2x12 四层交错墙（y=0,3,6,9），覆盖底部到顶部 4 个高度带、8 件可改普通砖
  const parts = [
    { id: 'l0a', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'l0b', part: '3003', color: 4, at: [4, 0, 0], rot: 0, step: 1 },
    { id: 'l1a', part: '3003', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    { id: 'l1b', part: '3001', color: 4, at: [2, 3, 0], rot: 0, step: 2 },
    { id: 'l2a', part: '3001', color: 4, at: [0, 6, 0], rot: 0, step: 3 },
    { id: 'l2b', part: '3003', color: 4, at: [4, 6, 0], rot: 0, step: 3 },
    { id: 'l3a', part: '3003', color: 4, at: [0, 9, 0], rot: 0, step: 4 },
    { id: 'l3b', part: '3001', color: 4, at: [2, 9, 0], rot: 0, step: 4 },
  ];
  const model = { format: 'brickbuild', parts };
  const rep = validate(model, catalog, AUDIT);
  assert.equal(rep.ok, true);
  assert.equal(rep.stats.connectedComponents, 1);
  const grid = makeGrid(parts, { xStuds: 6, zStuds: 2, yPlates: 12 });
  return { model, grid };
}

test('19-G：traceMultilayerSearch 与 default / balanced 实际求解一一对应、定序且不修改输入', () => {
  const { model, grid } = fourLayerWallFixture();
  const snapModel = structuredClone(model);
  const snapGridData = Array.from(grid.data);
  const snapVariants = structuredClone(INDEX.variants);

  // 省略 schedule 与显式 schedule:'default' 逐字一致
  const omitted = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 24 });
  const explicitDefault = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 24, schedule: 'default' });
  assert.deepEqual(explicitDefault, omitted);

  for (const schedule of [undefined, 'balanced']) {
    const gen = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 24, schedule });
    const trace = traceMultilayerSearch({ model, catalog, grid, index: INDEX, limit: 24, schedule });
    const trace2 = traceMultilayerSearch({ model, catalog, grid, index: INDEX, limit: 24, schedule });
    assert.deepEqual(trace2, trace, 'trace 必须确定性可复现');
    assertInvariants(model, gen, { maxLimit: 24 });

    assert.equal(trace.schedule, schedule ?? 'default');
    assert.deepEqual(trace.stats, gen.stats, 'trace.stats 必须与实际求解 stats 逐字段一致');
    assert.equal(trace.signatures.length, gen.candidates.length);
    assert.equal(trace.candidateMeta.length, gen.candidates.length);
    assert.equal(trace.regions.length, gen.stats.regionsBuilt);
    assert.equal(trace.regions.filter((r) => r.visited).length, gen.stats.regionsVisited);
    assert.equal(trace.regions.reduce((sum, r) => sum + r.attempted, 0), gen.candidates.length);

    // 签名固定格式与候选同序一一对应
    const expectedSigs = gen.candidates.map(expectedSignature);
    assert.deepEqual(trace.signatures, expectedSigs);
    assert.equal(new Set(trace.signatures).size, trace.signatures.length, '签名不得重复');
    for (let i = 0; i < gen.candidates.length; i++) {
      assert.equal(trace.candidateMeta[i].id, gen.candidates[i].id);
      assert.deepEqual(trace.candidateMeta[i].removedIds, gen.candidates[i].removedIds);
      assert.equal(trace.candidateMeta[i].valid, gen.candidates[i].physical.valid);
      assert.equal(trace.candidateMeta[i].crossLayer, gen.candidates[i].crossLayer);
      const reg = trace.regions[trace.candidateMeta[i].regionIndex];
      assert.ok(reg.visited && reg.candidateIndices.includes(i));
    }
  }

  assert.deepEqual(model, snapModel);
  assert.deepEqual(Array.from(grid.data), snapGridData);
  assert.deepEqual(INDEX.variants, snapVariants);
});

test('19-G：schedule:balanced 在四层夹具等预算下显著提升高度与类别覆盖，保留同层小区域与多件跨层', () => {
  const { model, grid } = fourLayerWallFixture();
  const limit = 16;
  const defTrace = traceMultilayerSearch({ model, catalog, grid, index: INDEX, limit });
  const balGen = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit, schedule: 'balanced' });
  const balTrace = traceMultilayerSearch({ model, catalog, grid, index: INDEX, limit, schedule: 'balanced' });
  assertInvariants(model, balGen, { maxLimit: limit });
  assert.equal(balTrace.regions.length, defTrace.regions.length, '两策略共享同一区域集合，仅调度不同');

  // 高度覆盖：默认策略从 y=0 扫描会集中在底层；balanced 在 16 次尝试内即覆盖全部 4 层（y=0,3,6,9）
  const yLevelsOf = (trace) => new Set(trace.regions.filter((r) => r.visited).flatMap((r) => r.ids.map((id) => model.parts.find((p) => p.id === id).at[1])));
  const defYs = yLevelsOf(defTrace);
  const balYs = yLevelsOf(balTrace);
  assert.equal(balYs.size, 4, `balanced 应在小预算内覆盖全部 4 层高度，实际 ${[...balYs]}`);
  assert.ok(balYs.size >= defYs.size, 'balanced 高度覆盖面不应低于默认策略');
  assert.ok(balYs.has(9), 'balanced 必须触达顶层 y=9 区域');

  // 四类区域（multilayer-multi / vertical-small / lateral / single）均衡配额
  const balCats = new Map();
  for (const r of balTrace.regions.filter((x) => x.visited)) {
    balCats.set(r.category, (balCats.get(r.category) ?? 0) + 1);
  }
  for (const cat of ['multilayer-multi', 'vertical-small', 'lateral', 'single']) {
    assert.ok((balCats.get(cat) ?? 0) >= 3, `balanced 应为 ${cat} 分配均衡配额，实际 ${balCats.get(cat) ?? 0}`);
  }

  // 同时保留有效跨层多件改铺与同层非跨层改铺
  assert.ok(balGen.candidates.some((c) => c.physical.valid && c.crossLayer && c.removedIds.length >= 2),
    'balanced 必须保留真实跨层多件物理可行探索');
  assert.ok(balGen.candidates.some((c) => c.physical.valid && !c.crossLayer),
    'balanced 必须保留同层非跨层物理可行探索');
});

test('19-G：trace 诊断可区分区域未生成、未访问、访问无此覆盖与较大区域裁去相同件', () => {
  const { model: baseModel, grid: baseGrid } = fourLayerWallFixture();
  // 在四层墙顶再加一个受保护确认件，验证受保护区「未生成」
  const lockedTop = { id: 'lockedTop', part: '3001', color: 4, at: [0, 12, 0], rot: 0, step: 5, status: 'confirmed' };
  const parts = [...baseModel.parts, lockedTop];
  const model = { format: 'brickbuild', parts };
  const grid = makeGrid(parts, { xStuds: 6, zStuds: 2, yPlates: 15 });

  const trSmall = traceMultilayerSearch({ model, catalog, grid, index: INDEX, limit: 8, schedule: 'balanced' });
  // 1) 区域未生成：受保护件 lockedTop 不在任何 region.ids 中，且显式列于 protectedIds
  assert.ok(trSmall.protectedIds.includes('lockedTop'));
  assert.equal(trSmall.eligibleIds.includes('lockedTop'), false);
  assert.equal(trSmall.regions.some((r) => r.ids.includes('lockedTop')), false);
  // 不相邻的两件（底层 l0a 与顶层 l3b）也不会组成区域
  assert.equal(trSmall.regions.some((r) => r.ids.length === 2 && r.ids.includes('l0a') && r.ids.includes('l3b')), false);

  // 2) 区域未访问：limit=8 远小于总区域数，必有 visited=false 且 attempted=0 的区域
  const unvisited = trSmall.regions.filter((r) => !r.visited);
  assert.ok(unvisited.length > 0);
  assert.ok(unvisited.every((r) => r.attempted === 0 && r.nodesExplored === 0));

  // 3) 访问但无目标覆盖 + 4) 较大区域裁去相同件产生更小改动
  const trFull = traceMultilayerSearch({ model, catalog, grid, index: INDEX, limit: 64, schedule: 'default' });
  const visitedSingle = trFull.regions.find((r) => r.visited && r.ids.length === 1);
  assert.ok(visitedSingle && visitedSingle.nodesExplored > 0);
  const impossibleSig = JSON.stringify([visitedSingle.ids, [JSON.stringify(['3005', 99, 99, 99, 100, 102, 100, 4])]]);
  assert.equal(trFull.signatures.includes(impossibleSig), false);

  const prunedEntry = trFull.candidateMeta.find((m) => m.prunedFromLarger);
  assert.ok(prunedEntry, '应记录较大区域裁去相同件后产生更小改动');
  assert.ok(prunedEntry.regionIds.length > prunedEntry.removedIds.length);
  assert.ok(trFull.regions[prunedEntry.regionIndex].prunedToSmaller >= 1);
});

test('19-G：非法 schedule、上限截断与不安全基线在 balanced 与 trace 下同样诚实处理', () => {
  const { model, grid } = fourLayerWallFixture();
  const badSched = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, schedule: 'unknown' });
  assert.equal(badSched.candidates.length, 0);
  assert.equal(badSched.stats.rejected['input-invalid'], 1);

  const badTrace = traceMultilayerSearch({ model, catalog, grid, index: INDEX, schedule: 'unknown' });
  assert.deepEqual(badTrace.regions, []);
  assert.deepEqual(badTrace.signatures, []);
  assert.equal(badTrace.stats.rejected['input-invalid'], 1);

  const zeroTrace = traceMultilayerSearch({ model, catalog, grid, index: INDEX, limit: 0, schedule: 'balanced' });
  assert.equal(zeroTrace.signatures.length, 0);
  assert.ok(zeroTrace.regions.length > 0 && zeroTrace.regions.every((r) => !r.visited && r.attempted === 0));
  assert.equal(zeroTrace.stats.budgetTruncated, true);

  const cappedBal = generateMultilayerCandidates({ model, catalog, grid, index: INDEX, limit: 500, schedule: 'balanced' });
  assertInvariants(model, cappedBal, { maxLimit: 256 });
  assert.equal(cappedBal.stats.limit, 256);
});
