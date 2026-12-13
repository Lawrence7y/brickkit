// Phase 19-F：局部精确替换几何可达性诊断（tools/multilayer-reachability.mjs）单元测试。
//
// 严格离线、零真值目录/out 依赖、纯合成控制夹具，覆盖：
//   1. 同一大砖对多板（跨层正例）+ 19-G 签名与 19-A 实产候选逐字对齐 + 同形方向对称等价 + 18-F 反证；
//   2. 错位（占据不符 / 孤立件 / 半格偏置）与错色（仅错色几何未变 / 基线单色参考错色 / 基线跨多色）；
//   3. 负原点归零（x/z 格、y 片，不旋转不镜像，签名坐标归零且与 18-F 原点一致）；
//   4. 锁件（status=proven / mechanisms）与非普通基线件阻断；
//   5. 特殊件（斜砖多盒、光面砖、圆件、SNOT、无底管透明砖）与不在索引 / 不在目录；
//   6. 整片错缝导致二部图闭包过大（超过 19-A 单区件数/面积/新增件预算）；
//   7. 静态 eligible 但物理不可行（通缝/断连）与基线不可用（physicalValid=null）；
//   8. 非连通移除集（removed-disconnected）；
//   9. 输入完全不可变、严禁导出可应用模型、确定性、JSON 可序列化及非法入参校验。
import test from 'node:test';
import assert from 'node:assert/strict';

import { partBoxes } from '../src/core/collision/boxes.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { loadSuiteCatalog } from '../tools/eval-candidate-reachability.mjs';
import { buildMultilayerIndex } from '../tools/multilayer-catalog.mjs';
import { generateMultilayerCandidates } from '../tools/multilayer-solver.mjs';
import { analyzeReachability, buildReplacementSignature, REACHABILITY_LIMITS } from '../tools/multilayer-reachability.mjs';

const CATALOG = loadSuiteCatalog();
const INDEX = buildMultilayerIndex(CATALOG);

function makeGrid(parts, dims) {
  const grid = new VoxelGrid(dims);
  for (const p of parts) {
    const def = CATALOG.parts[p.part];
    if (!def || def.occupies === false) continue;
    for (const b of partBoxes(p, def)) {
      for (let y = Math.floor(b.y0); y < Math.ceil(b.y1); y++) {
        for (let z = Math.floor(b.z0); z < Math.ceil(b.z1); z++) {
          for (let x = Math.floor(b.x0); x < Math.ceil(b.x1); x++) {
            if (grid.inBounds(x, y, z)) grid.set(x, y, z, 1);
          }
        }
      }
    }
  }
  return grid;
}

function solverCandidateSignature(cand) {
  const byId = new Map(cand.model.parts.map((p) => [p.id, p]));
  const addedKeys = cand.addedIds.map((id) => {
    const p = byId.get(id);
    const [b] = partBoxes(p, CATALOG.parts[p.part]);
    return JSON.stringify([p.part, b.x0, b.y0, b.z0, b.x1, b.y1, b.z1, p.color]);
  }).sort();
  return JSON.stringify([cand.removedIds.slice().sort(), addedKeys]);
}

function assertNoApplicableModelExported(value, path = '$') {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (item && typeof item === 'object' && !Array.isArray(item)
        && typeof item.part === 'string' && Array.isArray(item.at)) {
        assert.fail(`严禁导出可应用零件对象，发现于 ${path}[${i}]`);
      }
      assertNoApplicableModelExported(item, `${path}[${i}]`);
    }
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    assert.notEqual(k, 'model', `严禁导出 model 字段（${path}.${k}）`);
    assert.notEqual(k, 'truth', `严禁导出 truth 字段（${path}.${k}）`);
    assert.notEqual(k, 'grid', `严禁导出 grid 字段（${path}.${k}）`);
    assertNoApplicableModelExported(v, `${path}.${k}`);
  }
}

function snapshot(obj) {
  return JSON.stringify(obj, (k, v) => (ArrayBuffer.isView(v) ? Array.from(v) : v));
}

test('同一大砖对多板（跨层正例）：物理可行、19-G 签名与 19-A 对齐、同形方向对称等价、18-F 反证一致', () => {
  // 底座 4×2 砖 (y=0..3) 不变；上层 4×2 砖 (y=3..6) 在真值中为 3 片 2×4 板（其中一片故意 rot:180 验对称等价）。
  const model = {
    format: 'brickbuild',
    parts: [
      { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'top_brick', part: '3001', color: 15, at: [0, 3, 0], rot: 0, step: 2 },
    ],
  };
  const truth = {
    format: 'brickbuild',
    parts: [
      { id: 't_base', part: '3001', color: 4, at: [0, 0, 0], rot: 180, step: 1 },
      { id: 't_p1', part: '3020', color: 15, at: [0, 3, 0], rot: 0, step: 2 },
      { id: 't_p2', part: '3020', color: 15, at: [0, 4, 0], rot: 180, step: 2 },
      { id: 't_p3', part: '3020', color: 15, at: [0, 5, 0], rot: 0, step: 2 },
    ],
  };
  const grid = makeGrid(model.parts, { xStuds: 4, yPlates: 6, zStuds: 2 });

  const res = analyzeReachability({ model, truth, catalog: CATALOG, grid, index: INDEX });
  assertNoApplicableModelExported(res);
  assert.deepEqual(JSON.parse(JSON.stringify(res)), res);
  assert.deepEqual(res.origin, [0, 0, 0]);
  assert.equal(res.baseline.usable, true);
  assert.equal(res.stats.exactUnchanged, 1);
  assert.equal(res.stats.eligible, 1);
  assert.equal(res.stats.eligiblePhysicalValid, 1);
  assert.equal(res.stats.eligibleCrossLayer, 1);
  assert.equal(res.stats.eligiblePhysicalValidCrossLayer, 1);
  assert.equal(res.stats.oracle.checked, true);
  assert.equal(res.stats.oracle.originMatches18F, true);
  assert.equal(res.stats.oracle.eligibleAllAddedExact, 1);
  assert.equal(res.stats.oracle.eligibleAllColorExact, 1);
  assert.deepEqual(res.stats.oracle.discrepancies, []);

  const unchanged = res.components.find((c) => c.reasons.includes('exact-unchanged'));
  assert.deepEqual(unchanged.removedIds, ['base']);
  assert.deepEqual(unchanged.truthIds, ['t_base']);
  assert.equal(unchanged.eligible, false);
  assert.equal(unchanged.signature, null);

  const comp = res.components.find((c) => c.eligible);
  assert.deepEqual(comp.removedIds, ['top_brick']);
  assert.deepEqual(comp.truthIds, ['t_p1', 't_p2', 't_p3']);
  assert.equal(comp.physicalValid, true);
  assert.deepEqual(comp.physicalReasons, []);
  assert.deepEqual(comp.reasons, []);
  assert.equal(comp.crossLayer, true);
  assert.deepEqual(comp.oracleVerified, { allAddedExact: true, allColorExact: true, netMatches: 3 });

  const expectedSig = JSON.stringify([
    ['top_brick'],
    [
      JSON.stringify(['3020', 0, 3, 0, 4, 4, 2, 15]),
      JSON.stringify(['3020', 0, 4, 0, 4, 5, 2, 15]),
      JSON.stringify(['3020', 0, 5, 0, 4, 6, 2, 15]),
    ].sort(),
  ]);
  assert.equal(comp.signature, expectedSig);

  // 用真实 19-A 求解器核对：签名逐字匹配且物理/跨层结论一致。
  const gen = generateMultilayerCandidates({ model, catalog: CATALOG, grid, index: INDEX, limit: 128 });
  const hit = gen.candidates.find((c) => solverCandidateSignature(c) === comp.signature);
  assert.ok(hit, '19-A 应能产出与 19-F 签名逐字一致的 1 砖换 3 板候选');
  assert.equal(hit.physical.valid, comp.physicalValid);
  assert.equal(hit.crossLayer, comp.crossLayer);
});

test('局部可行同层正例 + 方形 rot 90/180/270 与矩形 rot 180 签名对称等价', () => {
  // 底层 4×2 砖不变；上层 4×2 砖在真值中为两块 2×2 砖（分别 rot:90 与 rot:270）。
  const model = {
    format: 'brickbuild',
    parts: [
      { id: 'b0', part: '3001', color: 1, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'b1', part: '3001', color: 1, at: [0, 3, 0], rot: 0, step: 2 },
    ],
  };
  const truthA = {
    format: 'brickbuild',
    parts: [
      { id: 't0', part: '3001', color: 1, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 't1', part: '3003', color: 1, at: [0, 3, 0], rot: 90, step: 2 },
      { id: 't2', part: '3003', color: 1, at: [2, 3, 0], rot: 270, step: 2 },
    ],
  };
  const truthB = {
    format: 'brickbuild',
    parts: [
      { id: 't0', part: '3001', color: 1, at: [0, 0, 0], rot: 180, step: 1 },
      { id: 't1', part: '3003', color: 1, at: [0, 3, 0], rot: 0, step: 2 },
      { id: 't2', part: '3003', color: 1, at: [2, 3, 0], rot: 180, step: 2 },
    ],
  };
  const grid = makeGrid(model.parts, { xStuds: 4, yPlates: 6, zStuds: 2 });

  const rA = analyzeReachability({ model, truth: truthA, catalog: CATALOG, grid, index: INDEX });
  const rB = analyzeReachability({ model, truth: truthB, catalog: CATALOG, grid, index: INDEX });
  const cA = rA.components.find((c) => c.eligible);
  const cB = rB.components.find((c) => c.eligible);
  assert.ok(cA && cB);
  assert.equal(cA.physicalValid, true);
  assert.equal(cA.crossLayer, false);
  assert.equal(cA.signature, cB.signature, '方形件不同转角应产出完全一致的 19-G 签名');
});

test('负原点归零：参考最小角在负坐标时按 partBoxes 归零且签名取归零格坐标', () => {
  const model = {
    format: 'brickbuild',
    parts: [
      { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'top', part: '3001', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    ],
  };
  // 真值整体平移到 [-5, -3, -2]，且上层换为两块 2×2 砖。
  const truth = {
    format: 'brickbuild',
    parts: [
      { id: 'tb', part: '3001', color: 4, at: [-5, -3, -2], rot: 0, step: 1 },
      { id: 't1', part: '3003', color: 4, at: [-5, 0, -2], rot: 0, step: 2 },
      { id: 't2', part: '3003', color: 4, at: [-3, 0, -2], rot: 0, step: 2 },
    ],
  };
  const grid = makeGrid(model.parts, { xStuds: 4, yPlates: 6, zStuds: 2 });

  const res = analyzeReachability({ model, truth, catalog: CATALOG, grid, index: INDEX });
  assert.deepEqual(res.origin, [-5, -3, -2]);
  assert.equal(res.stats.oracle.originMatches18F, true);
  assert.equal(res.stats.exactUnchanged, 1);
  assert.equal(res.stats.eligible, 1);
  assert.equal(res.stats.eligiblePhysicalValid, 1);

  const comp = res.components.find((c) => c.eligible);
  assert.equal(comp.signature, JSON.stringify([
    ['top'],
    [
      JSON.stringify(['3003', 0, 3, 0, 2, 6, 2, 4]),
      JSON.stringify(['3003', 2, 3, 0, 4, 6, 2, 4]),
    ].sort(),
  ]));
});

test('错色细粒度诊断：区分「仅错色未换件」「基线单色参考错色(noColor可换回)」「基线跨多色(连19-A区域都阻断)」', () => {
  // 底座 4×2 砖 (y=0..3) 仅色异（4 vs 14）→ exact-part-unchanged + voxel-color-changed
  // 中层 4×2 砖 (y=3..6) 基线单色 4，真值两块 2×2 砖色 15 → colorBlockedMonochromeBaseline (noColor 可行且 18-F allAddedExact=true)
  // 顶层两块 2×2 砖 (y=6..9) 基线跨两色（4 与 1），真值一块 4×2 砖色 4 → colorBlockedBaselineMulticolor
  const model = {
    format: 'brickbuild',
    parts: [
      { id: 'b_base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'b_mid', part: '3001', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
      { id: 'b_top_l', part: '3003', color: 4, at: [0, 6, 0], rot: 0, step: 3 },
      { id: 'b_top_r', part: '3003', color: 1, at: [2, 6, 0], rot: 0, step: 3 },
    ],
  };
  const truth = {
    format: 'brickbuild',
    parts: [
      { id: 't_base', part: '3001', color: 14, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 't_mid_l', part: '3003', color: 15, at: [0, 3, 0], rot: 0, step: 2 },
      { id: 't_mid_r', part: '3003', color: 15, at: [2, 3, 0], rot: 0, step: 2 },
      { id: 't_top', part: '3001', color: 4, at: [0, 6, 0], rot: 0, step: 3 },
    ],
  };
  const grid = makeGrid(model.parts, { xStuds: 4, yPlates: 9, zStuds: 2 });

  const res = analyzeReachability({ model, truth, catalog: CATALOG, grid, index: INDEX });
  assert.equal(res.stats.eligible, 0);
  assert.equal(res.stats.exactGeometryColorOnly, 1);
  assert.equal(res.stats.geometryEligible, 2);
  assert.equal(res.stats.colorBlockedOnly, 2);
  assert.equal(res.stats.colorBlockedMonochromeBaseline, 1);
  assert.equal(res.stats.colorBlockedMonochromePhysicalValid, 1);
  assert.equal(res.stats.colorBlockedBaselineMulticolor, 1);
  assert.equal(res.stats.colorBlockedBaselineMulticolorPhysicalValid, 1);

  const cBase = res.components.find((c) => c.removedIds.includes('b_base'));
  assert.deepEqual(cBase.reasons, ['exact-part-unchanged', 'voxel-color-changed']);
  assert.equal(cBase.noColor.geometryEligible, false);
  assert.equal(cBase.partMatchSummary.exactPartCount, 1);
  assert.equal(cBase.partMatchSummary.exactPartColorCount, 0);

  const cMid = res.components.find((c) => c.removedIds.includes('b_mid'));
  assert.equal(cMid.eligible, false);
  assert.equal(cMid.physicalValid, null);
  assert.equal(cMid.signature, null);
  assert.deepEqual(cMid.reasons, ['voxel-color-changed']);
  assert.equal(cMid.noColor.colorBlockedOnly, true);
  assert.equal(cMid.noColor.monochromeBaseline, true);
  assert.equal(cMid.noColor.baselineMulticolor, false);
  assert.equal(cMid.noColor.physicalValid, true);
  assert.ok(cMid.noColor.baselineColorSignature);
  // 18-F 反证：用基线单色换入真值两块 2×2 砖时，件号精确命中(allAddedExact=true)但颜色不匹配(allColorExact=false)
  assert.deepEqual(cMid.oracleVerified, { allAddedExact: true, allColorExact: false, netMatches: 2 });

  const cTop = res.components.find((c) => c.removedIds.includes('b_top_l'));
  assert.equal(cTop.eligible, false);
  assert.equal(cTop.physicalValid, null);
  assert.ok(cTop.reasons.includes('baseline-multicolor'));
  assert.ok(cTop.reasons.includes('voxel-color-changed'));
  assert.equal(cTop.noColor.colorBlockedOnly, true);
  assert.equal(cTop.noColor.monochromeBaseline, false);
  assert.equal(cTop.noColor.baselineMulticolor, true);
  assert.equal(cTop.noColor.baselineColorSignature, null);
});

test('错位、孤立件与半格偏置：精确检出 occupancy-mismatch / isolated / target-off-grid', () => {
  const model = {
    format: 'brickbuild',
    parts: [
      { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'left', part: '3003', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
      { id: 'only_base', part: '3005', color: 4, at: [3, 3, 1], rot: 0, step: 2 },
    ],
  };
  const truth = {
    format: 'brickbuild',
    parts: [
      { id: 't_base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      // 错位 1 格：占据 [1..3] 而不是 [0..2]，与 left 部分重叠但占据不等
      { id: 't_shift', part: '3003', color: 4, at: [1, 3, 0], rot: 0, step: 2 },
      // 孤立参考件：在基线空气区域 [0, 6, 0]
      { id: 't_iso', part: '3005', color: 4, at: [0, 6, 0], rot: 0, step: 3 },
    ],
  };
  const grid = makeGrid([...model.parts, ...truth.parts], { xStuds: 4, yPlates: 9, zStuds: 2 });

  const res = analyzeReachability({ model, truth, catalog: CATALOG, grid, index: INDEX });
  assert.equal(res.stats.eligible, 0);
  assert.equal(res.stats.isolatedBaselineComponents, 1);
  assert.equal(res.stats.isolatedTruthComponents, 1);

  const shiftComp = res.components.find((c) => c.removedIds.includes('left'));
  assert.deepEqual(shiftComp.truthIds, ['t_shift']);
  assert.ok(shiftComp.reasons.includes('occupancy-mismatch'));
  assert.equal(shiftComp.crossLayer, null);

  const isoBase = res.components.find((c) => c.removedIds.includes('only_base'));
  assert.deepEqual(isoBase.truthIds, []);
  assert.ok(isoBase.reasons.includes('isolated-baseline'));
  assert.ok(isoBase.reasons.includes('occupancy-mismatch'));

  const isoTruth = res.components.find((c) => c.truthIds.includes('t_iso'));
  assert.deepEqual(isoTruth.removedIds, []);
  assert.ok(isoTruth.reasons.includes('isolated-truth'));
  assert.ok(isoTruth.reasons.includes('occupancy-mismatch'));

  // 半格偏置参考件（不能当直立整数实心件）
  const truthHalf = {
    format: 'brickbuild',
    parts: [
      { id: 't_base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 't_half', part: '3003', color: 4, at: [0.5, 3, 0], rot: 0, step: 2 },
    ],
  };
  const resHalf = analyzeReachability({ model, truth: truthHalf, catalog: CATALOG, grid, index: INDEX });
  const halfComp = resHalf.components.find((c) => c.truthIds.includes('t_half'));
  assert.ok(halfComp.reasons.includes('target-off-grid'));
  assert.ok(halfComp.reasons.includes('occupancy-mismatch'));
});

test('锁件（status=proven 与 mechanisms）阻断替换', () => {
  const model = {
    format: 'brickbuild',
    parts: [
      { id: 'b0', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1, status: 'proven' },
      { id: 'b1', part: '3001', color: 4, at: [0, 3, 0], rot: 0, step: 2, status: 'proven' },
      { id: 'b2', part: '3001', color: 4, at: [0, 6, 0], rot: 0, step: 3 },
    ],
    mechanisms: [{ id: 'm1', type: 'hinge', parts: [], groups: [['b2']] }],
  };
  const truth = {
    format: 'brickbuild',
    parts: [
      { id: 't0', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 't1a', part: '3003', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
      { id: 't1b', part: '3003', color: 4, at: [2, 3, 0], rot: 0, step: 2 },
      { id: 't2a', part: '3003', color: 4, at: [0, 6, 0], rot: 0, step: 3 },
      { id: 't2b', part: '3003', color: 4, at: [2, 6, 0], rot: 0, step: 3 },
    ],
  };
  const grid = makeGrid(model.parts, { xStuds: 4, yPlates: 9, zStuds: 2 });

  const res = analyzeReachability({ model, truth, catalog: CATALOG, grid, index: INDEX });
  assert.equal(res.stats.eligible, 0);
  const c1 = res.components.find((c) => c.removedIds.includes('b1'));
  const c2 = res.components.find((c) => c.removedIds.includes('b2'));
  assert.deepEqual(c1.reasons, ['baseline-protected']);
  assert.deepEqual(c2.reasons, ['baseline-protected']);
  assert.equal(c1.physicalValid, null);
  assert.equal(c1.signature, null);
});

test('特殊件（斜砖多盒/光面砖/透明无底管砖/SNOT）、不在索引、不在目录', () => {
  // 1) 斜砖 3039（多盒台阶，不能当实心砖）、光面砖 3068b、透明无底管 3065 分别替换普通砖板
  const model = {
    format: 'brickbuild',
    parts: [
      { id: 'base', part: '3034', color: 1, at: [0, 0, 0], rot: 0, step: 1 }, // 2×8 板
      { id: 'b_slope', part: '3003', color: 4, at: [0, 1, 0], rot: 0, step: 2 }, // 被斜砖 3039 替换
      { id: 'b_tile', part: '3022', color: 4, at: [2, 1, 0], rot: 0, step: 2 }, // 被光面砖 3068b 替换
      { id: 'b_3065', part: '3004', color: 4, at: [4, 1, 0], rot: 0, step: 2 }, // 被 3065 替换
      { id: 'b_round', part: '3941', color: 4, at: [6, 1, 0], rot: 0, step: 2 }, // 基线非普通（圆砖）
    ],
  };
  const truth = {
    format: 'brickbuild',
    parts: [
      { id: 't_base', part: '3034', color: 1, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 't_slope', part: '3039', color: 4, at: [0, 1, 0], rot: 0, step: 2 },
      { id: 't_tile', part: '3068b', color: 4, at: [2, 1, 0], rot: 0, step: 2 },
      { id: 't_3065', part: '3065', color: 4, at: [4, 1, 0], rot: 0, step: 2 },
      { id: 't_plain', part: '3003', color: 4, at: [6, 1, 0], rot: 0, step: 2 },
    ],
  };
  const grid = makeGrid(model.parts, { xStuds: 8, yPlates: 4, zStuds: 2 });

  const res = analyzeReachability({ model, truth, catalog: CATALOG, grid, index: INDEX });
  assert.equal(res.stats.eligible, 0);

  const cSlope = res.components.find((c) => c.removedIds.includes('b_slope'));
  assert.ok(cSlope.reasons.includes('target-special'));
  assert.ok(cSlope.reasons.includes('occupancy-mismatch'), '斜砖多盒实体小于 2×2 实心砖，必报 occupancy-mismatch');

  const cTile = res.components.find((c) => c.removedIds.includes('b_tile'));
  assert.deepEqual(cTile.reasons, ['target-special']);

  const c3065 = res.components.find((c) => c.removedIds.includes('b_3065'));
  assert.deepEqual(c3065.reasons, ['target-special']);

  const cRound = res.components.find((c) => c.removedIds.includes('b_round'));
  assert.ok(cRound.reasons.includes('baseline-not-plain'));

  // 2) 目标为普通砖 3003 但注入的 index 排除了 3003 → target-not-in-index
  const restrictedIndex = {
    variants: INDEX.variants.filter((v) => v.part !== '3003'),
    at(anchor) {
      return INDEX.at(anchor).filter((v) => v.part !== '3003');
    },
  };
  const m2 = {
    format: 'brickbuild',
    parts: [
      { id: 'a0', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'a1', part: '3001', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    ],
  };
  const t2 = {
    format: 'brickbuild',
    parts: [
      { id: 'ta0', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'ta1', part: '3003', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
      { id: 'ta2', part: '3003', color: 4, at: [2, 3, 0], rot: 0, step: 2 },
    ],
  };
  const g2 = makeGrid(m2.parts, { xStuds: 4, yPlates: 6, zStuds: 2 });
  const rIdx = analyzeReachability({ model: m2, truth: t2, catalog: CATALOG, grid: g2, index: restrictedIndex });
  assert.equal(rIdx.stats.eligible, 0);
  const cIdx = rIdx.components.find((c) => c.removedIds.includes('a1'));
  assert.deepEqual(cIdx.reasons, ['target-not-in-index']);

  // 3) 目标件号完全不在 catalog.parts 中 → target-not-in-catalog
  const tMissing = {
    format: 'brickbuild',
    parts: [
      { id: 'ta0', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'ta_ghost', part: '999999-missing', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    ],
  };
  const rMiss = analyzeReachability({ model: m2, truth: tMissing, catalog: CATALOG, grid: g2, index: INDEX });
  const cMiss = rMiss.components.find((c) => c.truthIds.includes('ta_ghost'));
  assert.ok(cMiss.reasons.includes('target-not-in-catalog'));
});

test('整片错缝导致二部图闭包过大：超过 19-A 件数/面积/新增件预算', () => {
  // 长度 18 格的单排墙（y=3..6），底层用一整排不变底砖（或大板）支撑。
  // 基线在 y=3..6 用 9 块 1×2 砖 [0..2, 2..4, ..., 16..18]；
  // 真值在 y=3..6 错半件为 [0..1, 1..3, 3..5, ..., 15..17, 17..18]（10 块砖）。
  // 二部图正体积重叠链把全部 9 个基线砖和 10 个参考砖锁进 1 个最小闭包：
  //   removedCount = 9 > MAX_REGION_PARTS(6), xzArea = 18 > MAX_REGION_XZ_AREA(16)。
  const baseParts = [];
  const truthParts = [];
  for (let x = 0; x < 18; x += 2) {
    baseParts.push({ id: `f_${x}`, part: '3004', color: 1, at: [x, 0, 0], rot: 0, step: 1 });
    truthParts.push({ id: `tf_${x}`, part: '3004', color: 1, at: [x, 0, 0], rot: 0, step: 1 });
    baseParts.push({ id: `w_${x}`, part: '3004', color: 4, at: [x, 3, 0], rot: 0, step: 2 });
  }
  truthParts.push({ id: 'tw_0', part: '3005', color: 4, at: [0, 3, 0], rot: 0, step: 2 });
  for (let x = 1; x <= 15; x += 2) {
    truthParts.push({ id: `tw_${x}`, part: '3004', color: 4, at: [x, 3, 0], rot: 0, step: 2 });
  }
  truthParts.push({ id: 'tw_17', part: '3005', color: 4, at: [17, 3, 0], rot: 0, step: 2 });

  const model = { format: 'brickbuild', parts: baseParts };
  const truth = { format: 'brickbuild', parts: truthParts };
  const grid = makeGrid(model.parts, { xStuds: 18, yPlates: 6, zStuds: 1 });

  const res = analyzeReachability({ model, truth, catalog: CATALOG, grid, index: INDEX });
  assert.equal(res.stats.exactUnchanged, 9);
  assert.equal(res.stats.eligible, 0);
  const wall = res.components.find((c) => c.removedIds.length === 9);
  assert.ok(wall, '整排错缝必须合并为唯一的 9↔10 最小闭包');
  assert.equal(wall.truthIds.length, 10);
  assert.equal(wall.metrics.xzArea, 18);
  assert.ok(wall.reasons.includes('exceeds-region-parts'));
  assert.ok(wall.reasons.includes('exceeds-region-xz-area'));
  assert.equal(wall.physicalValid, null);
  assert.equal(wall.signature, null);

  // 再测新增件预算超限：1 块 2×4 砖 (24 体素) 在真值中拆成 7 块 1×2/1×1 板，超过 max(1+4, 6)=6
  const mBud = {
    format: 'brickbuild',
    parts: [
      { id: 'b0', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'b1', part: '3001', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    ],
  };
  const tBud = {
    format: 'brickbuild',
    parts: [
      { id: 't0', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      // y=3: 2×4 板 (1 件)
      { id: 'tp0', part: '3020', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
      // y=4: 2×4 板 (1 件)
      { id: 'tp1', part: '3020', color: 4, at: [0, 4, 0], rot: 0, step: 2 },
      // y=5: 5 件板拼满 4×2 (总计 7 件 > 6)
      { id: 'tp2', part: '3022', color: 4, at: [0, 5, 0], rot: 0, step: 2 },
      { id: 'tp3', part: '3024', color: 4, at: [2, 5, 0], rot: 0, step: 2 },
      { id: 'tp4', part: '3024', color: 4, at: [3, 5, 0], rot: 0, step: 2 },
      { id: 'tp5', part: '3024', color: 4, at: [2, 5, 1], rot: 0, step: 2 },
      { id: 'tp6', part: '3024', color: 4, at: [3, 5, 1], rot: 0, step: 2 },
    ],
  };
  const gBud = makeGrid(mBud.parts, { xStuds: 4, yPlates: 6, zStuds: 2 });
  const rBud = analyzeReachability({ model: mBud, truth: tBud, catalog: CATALOG, grid: gBud, index: INDEX });
  const cBud = rBud.components.find((c) => c.removedIds.includes('b1'));
  assert.deepEqual(cBud.reasons, ['exceeds-added-budget']);
  assert.equal(cBud.eligible, false);
});

test('静态 eligible 但物理不可行（拆分引发断连/通缝）与基线不可用（physicalValid=null）', () => {
  // 构造两层桥接：底排两块 2×2 砖靠上层一块 4×2 砖拉成单连通；
  // 真值把上层 4×2 砖拆成两块 2×2 砖，静态全过 19-A 规则但拆完后模型断成 2 个连通分量！
  const model = {
    format: 'brickbuild',
    parts: [
      { id: 'bl', part: '3003', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'br', part: '3003', color: 4, at: [2, 0, 0], rot: 0, step: 1 },
      { id: 'bridge', part: '3001', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    ],
  };
  const truth = {
    format: 'brickbuild',
    parts: [
      { id: 'tbl', part: '3003', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'tbr', part: '3003', color: 4, at: [2, 0, 0], rot: 0, step: 1 },
      { id: 'ttl', part: '3003', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
      { id: 'ttr', part: '3003', color: 4, at: [2, 3, 0], rot: 0, step: 2 },
    ],
  };
  const grid = makeGrid(model.parts, { xStuds: 4, yPlates: 6, zStuds: 2 });

  const res = analyzeReachability({ model, truth, catalog: CATALOG, grid, index: INDEX });
  assert.equal(res.stats.eligible, 1);
  assert.equal(res.stats.eligiblePhysicalValid, 0);
  assert.equal(res.stats.eligiblePhysicalInvalid, 1);

  const comp = res.components.find((c) => c.eligible);
  assert.equal(comp.physicalValid, false);
  assert.ok(comp.physicalReasons.includes('disconnected') || comp.physicalReasons.includes('vertical-through-seam'));
  assert.ok(comp.signature, 'eligible 分量即使物理不可行仍应输出 19-G 签名');

  // 基线本身已断开（不可用）：eligible 分量必须保守标 physicalValid=null 并给出 baseline-unsafe 理由。
  const brokenModel = {
    format: 'brickbuild',
    parts: [
      { id: 'bl', part: '3003', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'br', part: '3003', color: 4, at: [4, 0, 0], rot: 0, step: 1 },
    ],
  };
  const brokenTruth = {
    format: 'brickbuild',
    parts: [
      { id: 'tbl1', part: '3004', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'tbl2', part: '3004', color: 4, at: [0, 0, 1], rot: 0, step: 1 },
      { id: 'tbr', part: '3003', color: 4, at: [4, 0, 0], rot: 0, step: 1 },
    ],
  };
  const gBroken = makeGrid(brokenModel.parts, { xStuds: 6, yPlates: 3, zStuds: 2 });
  const rBroken = analyzeReachability({ model: brokenModel, truth: brokenTruth, catalog: CATALOG, grid: gBroken, index: INDEX });
  assert.equal(rBroken.baseline.usable, false);
  assert.equal(rBroken.stats.eligible, 1);
  assert.equal(rBroken.stats.eligiblePhysicalUnverified, 1);
  const cBroken = rBroken.components.find((c) => c.eligible);
  assert.equal(cBroken.physicalValid, null);
  assert.deepEqual(cBroken.physicalReasons, ['baseline-unsafe']);
});

test('非连通移除集：检出 removed-disconnected', () => {
  // 基线两块 1×1 砖在 x=0 与 x=2（中间空 1 格），真值一块 1×3 砖同时压住两块 → 同一闭包但移除集非 6-邻接连通
  const model = {
    format: 'brickbuild',
    parts: [
      { id: 'base', part: '3622', color: 1, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'p_l', part: '3005', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
      { id: 'p_r', part: '3005', color: 4, at: [2, 3, 0], rot: 0, step: 2 },
    ],
  };
  const truth = {
    format: 'brickbuild',
    parts: [
      { id: 't_base', part: '3622', color: 1, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 't_span', part: '3622', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    ],
  };
  const grid = makeGrid([...model.parts, ...truth.parts], { xStuds: 3, yPlates: 6, zStuds: 1 });
  const res = analyzeReachability({ model, truth, catalog: CATALOG, grid, index: INDEX });
  const comp = res.components.find((c) => c.truthIds.includes('t_span'));
  assert.deepEqual(comp.removedIds, ['p_l', 'p_r']);
  assert.ok(comp.reasons.includes('removed-disconnected'));
  assert.ok(comp.reasons.includes('occupancy-mismatch'));
});

test('输入严格不变、确定性、buildReplacementSignature 常量与非法入参拦截', () => {
  const model = {
    format: 'brickbuild',
    parts: [
      { id: 'b0', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'b1', part: '3001', color: 15, at: [0, 3, 0], rot: 0, step: 2 },
    ],
  };
  const truth = {
    format: 'brickbuild',
    parts: [
      { id: 't0', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 't1', part: '3020', color: 15, at: [0, 3, 0], rot: 0, step: 2 },
      { id: 't2', part: '3020', color: 15, at: [0, 4, 0], rot: 0, step: 2 },
      { id: 't3', part: '3020', color: 15, at: [0, 5, 0], rot: 0, step: 2 },
    ],
  };
  const grid = makeGrid(model.parts, { xStuds: 4, yPlates: 6, zStuds: 2 });

  const beforeModel = snapshot(model);
  const beforeTruth = snapshot(truth);
  const beforeGrid = snapshot(grid);
  const beforeIndex = snapshot(INDEX.variants);

  const r1 = analyzeReachability({ model, truth, catalog: CATALOG, grid, index: INDEX });
  const r2 = analyzeReachability({ model, truth, catalog: CATALOG, grid, index: INDEX });

  assert.deepEqual(r1, r2, '两次同步调用输出必须逐字确定一致');
  assert.equal(snapshot(model), beforeModel, 'model 不得被修改');
  assert.equal(snapshot(truth), beforeTruth, 'truth 不得被修改');
  assert.equal(snapshot(grid), beforeGrid, 'grid 不得被修改');
  assert.equal(snapshot(INDEX.variants), beforeIndex, 'index.variants 不得被修改');
  assert.equal(REACHABILITY_LIMITS.MAX_REGION_PARTS, 6);
  assert.equal(typeof buildReplacementSignature, 'function');

  // 非法入参应显式抛错
  assert.throws(() => analyzeReachability({}), TypeError);
  assert.throws(() => analyzeReachability({ model: { parts: [] }, truth, catalog: CATALOG, grid, index: INDEX }), TypeError);
  assert.throws(() => analyzeReachability({ model, truth: { parts: [] }, catalog: CATALOG, grid, index: INDEX }), TypeError);
  assert.throws(() => analyzeReachability({ model, truth, catalog: CATALOG, grid: null, index: INDEX }), TypeError);
  assert.throws(() => analyzeReachability({ model, truth, catalog: CATALOG, grid, index: {} }), TypeError);
});
