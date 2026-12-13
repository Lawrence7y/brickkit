// Phase 22-A：三张补拍机位几何规划的接口 / 判据 / 负例测试。
//
// 诚实声明：
//  · 目录与零件几何是**真实**的（`test/helpers/structure-fixture.mjs` 的 CATALOG，
//    真实 `partBoxes` 多盒、真实 4073 圆板条目 `kind:'round'`），模型落位由本文件构造。
//  · `physical` 标志由夹具**声明**，不代表真实物理校验：物理复验是 21-C/21-D 的职责，
//    本模块只按契约读 `physical.valid`（不合格的候选绝不当目标，见下）。
//  · 本文件**没有任何照片**：规划器不读像素，夹具里的 `colorViews` 只放空数组或垃圾掩膜，
//    用来证明「像素进不了决策」。因此这里的「可测」只是**几何预测**，不构成照片支持率声明。
//  · 判据复核（`maxTwoViewOverAllTriples`）是测试内**独立**实现的 `abs(dot) <= 0.9` 规则，
//    不含规划器的任何代码复用，用来验证穷举确实取到主目标最大值。
import test from 'node:test';
import assert from 'node:assert/strict';

import { retakePoses } from '../tools/retake-planner.mjs';
import { planRoundRetakes } from '../tools/round-retake-planner.mjs';
import { CATALOG } from './helpers/structure-fixture.mjs';

// ── 夹具工具 ────────────────────────────────────────────────────────────────

const P = (id, part, color, at, rot = 0) => ({ id, part, color, at: [...at], rot });
const modelOf = (parts) => ({ format: 'brickbuild', parts });
const DIMS = Object.freeze({ xStuds: 4, yPlates: 4, zStuds: 4 });
const makeGrid = (over = {}) => ({ ...DIMS, colorViews: [], projectVoxelToView: () => [0, 0], ...over });

/** 圆板候选：把 `removedIds` 指到的平板换成 `added` 里的 1×1 圆板，物理标志由夹具声明。 */
function roundCandidate(baseModel, { id, removedIds, added, physical = { valid: true, reasons: [] } }) {
  const after = modelOf([...baseModel.parts.filter((p) => !removedIds.includes(p.id)), ...added]);
  return { id, kind: 'round', model: after, removedIds: [...removedIds], addedIds: added.map((p) => p.id), physical };
}

/** 递归冻结：纯函数若改动入参，模块严格模式下会直接抛错。 */
function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

const unit = (v) => {
  const len = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / len, v[1] / len, v[2] / len];
};
const dirOf = (az, el) => {
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
  return unit([Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)]);
};
const absDot = (a, b) => Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
const NONCOLLINEAR = 0.9;

const POSES = retakePoses();
const POSE_BY_ID = new Map(POSES.map((p) => [p.photoId, p]));
const dirOfPose = (photoId) => {
  const pose = POSE_BY_ID.get(photoId);
  assert.ok(pose, `未知机位 ${photoId}`);
  return dirOf(pose.az, pose.el);
};

/**
 * 独立复核主目标：给定每个候选的「可测机位集合」，穷举 C(72,3) 求
 * 「至少一对非共线机位都可测」的候选数最大值（不依赖规划器内部结构）。
 */
function maxTwoViewOverAllTriples(measurableByCandidate) {
  const dirs = POSES.map((p) => dirOf(p.az, p.el));
  const idx = new Map(POSES.map((p, i) => [p.photoId, i]));
  const indep = (i, j) => absDot(dirs[i], dirs[j]) <= NONCOLLINEAR;
  const sets = measurableByCandidate.map((ids) => new Set(ids.map((id) => idx.get(id))));
  const score = (a, b, c) => {
    let n = 0;
    for (const set of sets) {
      const inA = set.has(a), inB = set.has(b), inC = set.has(c);
      const count = (inA ? 1 : 0) + (inB ? 1 : 0) + (inC ? 1 : 0);
      if (count < 2) continue;
      if ((inA && ((inB && indep(a, b)) || (inC && indep(a, c)))) || (inB && inC && indep(b, c))) n++;
    }
    return n;
  };
  let best = 0;
  for (let a = 0; a < POSES.length - 2; a++) {
    for (let b = a + 1; b < POSES.length - 1; b++) {
      if (!indep(a, b)) continue;
      for (let c = b + 1; c < POSES.length; c++) {
        if (!indep(a, c) || !indep(b, c)) continue;
        const s = score(a, b, c);
        if (s > best) best = s;
      }
    }
  }
  return best;
}

/** 同一夹具上三张机位的候选数（用于复核规划器报出的取值）。 */
function twoViewForTriple(measurableByCandidate, photoIds) {
  const dirs = photoIds.map(dirOfPose);
  const sets = measurableByCandidate.map((ids) => new Set(ids));
  let n = 0;
  for (const set of sets) {
    const present = photoIds.filter((id) => set.has(id));
    if (present.length < 2) continue;
    if (dirs.length < 2) continue;
    let ok = false;
    for (let i = 0; i < photoIds.length; i++) {
      for (let j = i + 1; j < photoIds.length; j++) {
        if (set.has(photoIds[i]) && set.has(photoIds[j]) && absDot(dirs[i], dirs[j]) <= NONCOLLINEAR) ok = true;
      }
    }
    if (ok) n++;
  }
  return n;
}

// ── 夹具：模型边缘的圆板（下方有柱、四周开阔）＝ 正例 ─────────────────────────
const edgeFixture = () => {
  const base = modelOf([
    P('e-axis0', '3024', 4, [0, 0, 0]),
    P('e-axis1', '3024', 4, [0, 1, 0]),
    P('e-top', '3024', 4, [0, 2, 0]),
  ]);
  const candidate = roundCandidate(base, {
    id: 'r-edge', removedIds: ['e-top'], added: [P('e-round', '4073', 4, [0, 2, 0])],
  });
  return { base, candidate };
};

// ── 夹具：被 4×4 平板整体包围的圆板（下方实体填充 + 同层邻件）＝ 反例 ─────────
const buriedFixture = () => {
  const base = modelOf([
    P('bx0', '3020', 4, [0, 0, 0]),
    P('bx1', '3020', 4, [0, 0, 2]),
    P('slab0', '3020', 4, [0, 1, 0]),
    P('slab1', '3020', 4, [0, 1, 2]),
    P('buried', '3024', 4, [1, 2, 1]),
  ]);
  const candidate = roundCandidate(base, {
    id: 'r-buried', removedIds: ['buried'], added: [P('r-buried-round', '4073', 4, [1, 2, 1])],
  });
  return { base, candidate };
};

// ── 1. 接口形状、固定三张、机位来源与两两非共线 ──────────────────────────────

test('返回固定三张 (45,30)(165,30)(285,30) 与 3 个来自 retakePoses 的两两非共线推荐机位', () => {
  const { base, candidate } = edgeFixture();
  const out = planRoundRetakes({ model: base, catalog: CATALOG, grid: makeGrid(), candidates: [candidate] });

  assert.deepEqual(Object.keys(out).sort(), ['diagnostics', 'fixed', 'planned']);
  assert.deepEqual(out.fixed, [
    { photoId: 'retake-45-30', az: 45, el: 30 },
    { photoId: 'retake-165-30', az: 165, el: 30 },
    { photoId: 'retake-285-30', az: 285, el: 30 },
  ]);
  assert.equal(out.planned.length, 3);
  assert.equal(new Set(out.planned.map((p) => p.photoId)).size, 3);
  for (const pose of out.planned) {
    assert.deepEqual(Object.keys(pose).sort(), ['az', 'el', 'photoId']);
    assert.ok(POSE_BY_ID.has(pose.photoId), `推荐机位 ${pose.photoId} 不在 retakePoses() 里`);
    const source = POSE_BY_ID.get(pose.photoId);
    assert.equal(pose.az, source.az);
    assert.equal(pose.el, source.el);
  }
  // 三张必须两两非共线（近似重复视角的补拍没有意义）。
  for (let i = 0; i < 3; i++) {
    for (let j = i + 1; j < 3; j++) {
      const dot = absDot(dirOf(out.planned[i].az, out.planned[i].el), dirOf(out.planned[j].az, out.planned[j].el));
      assert.ok(dot <= NONCOLLINEAR, `推荐机位 ${out.planned[i].photoId}/${out.planned[j].photoId} 共线: |dot|=${dot}`);
    }
  }
  // 诊断：机位数量、成本、判据常量、明确的「预测而非支持率」声明。
  assert.equal(out.diagnostics.poseCount, 3);
  assert.equal(out.diagnostics.predictionResolution, 1280);
  assert.equal(out.diagnostics.readPhotoPixels, false);
  assert.equal(out.diagnostics.usedHistoricalScores, false);
  assert.equal(out.diagnostics.constraints.noncollinearCos, 0.9);
  assert.ok(out.diagnostics.cost.triplesEvaluated > 0);
  assert.ok(out.diagnostics.cost.work > 0);
  assert.match(out.diagnostics.selection.note, /不是实际照片支持率/);
  assert.match(out.diagnostics.selection.rationale, /固定对照/);
  assert.deepEqual(out.diagnostics.fixed, out.fixed);
  assert.equal(out.diagnostics.plannedPoseContribution.poses, 3);
  assert.equal(
    out.diagnostics.plannedPoseContribution.withoutAnyPrediction,
    out.diagnostics.plannedPoses.filter((p) => !p.contributes).length,
  );
  assert.deepEqual(out.diagnostics.selection.order, [
    'candidateTwoView', 'partTwoView', 'partOneView', 'candidateOneView',
    'gapSampleSum', 'partSurfacePxSum', 'dispersionMin', 'dispersionMean', 'lexicographic',
  ]);
  // JSON 可序列化（纯数据，不含函数 / 类实例）。
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(out)));
});

// ── 2. 正例：边缘圆板在 ≥2 个非共线机位按几何可测，且穷举取到主目标最大值 ─────

test('边缘圆板正例：候选在两个非共线机位可测，主目标与独立穷举复核一致', () => {
  const { base, candidate } = edgeFixture();
  const out = planRoundRetakes({ model: base, catalog: CATALOG, grid: makeGrid(), candidates: [candidate] });

  assert.equal(out.diagnostics.reason, 'planned-by-exhaustive-geometry');
  assert.equal(out.diagnostics.applicable, true);
  assert.equal(out.diagnostics.counts.qualified, 1);
  // 同一批可测机位里必然存在共线对（同 el 相邻 az），主目标只认非共线对。
  assert.ok(out.diagnostics.counts.collinearCandidatePosePairsRejected > 0);
  const detail = out.diagnostics.candidates[0];
  assert.equal(detail.id, 'r-edge');
  assert.ok(detail.measurablePoses.length >= 2, '边缘圆板至少在两个机位上应有可归因角隙');
  assert.equal(detail.cells.length, 1);
  assert.deepEqual(detail.cells[0].at, [0, 2, 0]);

  // 主目标：1 个候选在所选三机位里存在非共线可测对；固定三张做不到（0）。
  assert.equal(out.diagnostics.selection.values.candidateTwoView, 1);
  assert.equal(out.diagnostics.selection.values.candidateOneView, 1);
  assert.equal(out.diagnostics.selection.fixedValues.candidateTwoView, 0);
  assert.equal(out.diagnostics.selection.deltaVsFixed.candidateTwoView, 1);
  // 逐件可见圆板表面：至少一个机位（顶面正对相机）。
  assert.ok(out.diagnostics.selection.values.partOneView >= 1);

  // 独立复核：用诊断里给出的可测机位集合自己穷举 72 选 3 的最大值。
  const measurable = out.diagnostics.candidates.map((c) => c.measurablePoses);
  assert.equal(maxTwoViewOverAllTriples(measurable), out.diagnostics.selection.values.candidateTwoView);
  assert.equal(
    twoViewForTriple(measurable, out.planned.map((p) => p.photoId)),
    out.diagnostics.selection.values.candidateTwoView,
  );

  // witnessPairs 里的配对确实非共线，且就是这两个机位。
  const witness = out.diagnostics.selection.witnessPairs.find((w) => w.candidateId === 'r-edge');
  assert.ok(witness && witness.witnesses.length > 0);
  const plannedIds = new Set(out.planned.map((p) => p.photoId));
  for (const { pair, absDot: reported } of witness.witnesses) {
    assert.ok(pair.every((id) => plannedIds.has(id)));
    const dot = absDot(dirOfPose(pair[0]), dirOfPose(pair[1]));
    assert.ok(dot <= NONCOLLINEAR);
    assert.ok(Math.abs(dot - reported) <= 1e-3);
  }

  // 逐件表面与角隙诊断都可读。
  assert.equal(out.diagnostics.candidates[0].parts.length, 1);
  assert.ok(out.diagnostics.candidates[0].skippedCorners.occluded > 0, '埋在下层里的角必须被记为不可测而非反证');
  assert.ok(out.diagnostics.plannedPoses.every((p) => p.occupancy > 0 && p.occupancy <= 1));
  // 每个推荐机位的方向与 az/el 一致（合理朝向）。
  for (const planned of out.diagnostics.plannedPoses) {
    const dir = dirOf(planned.az, planned.el);
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(dir[i] - planned.dir[i]) <= 1e-3);
  }
});

// ── 3. 反例：整体被填死时没有任何可测目标，明确退回固定三张 ──────────────────

test('反例：圆板被整体包围时无可测目标，明确退回固定三张并说明原因', () => {
  const { base, candidate } = buriedFixture();
  const out = planRoundRetakes({ model: base, catalog: CATALOG, grid: makeGrid(), candidates: [candidate] });

  assert.equal(out.diagnostics.applicable, true);
  assert.equal(out.diagnostics.reason, 'fallback-fixed:no-measurable-target');
  assert.deepEqual(out.planned, out.fixed);
  assert.deepEqual(out.planned.map((p) => p.photoId), ['retake-45-30', 'retake-165-30', 'retake-285-30']);
  assert.equal(out.diagnostics.counts.measurableCandidatePosePairs, 0);
  const detail = out.diagnostics.candidates[0];
  assert.deepEqual(detail.measurablePoses, []);
  assert.equal(out.diagnostics.selection, undefined, '没有可测目标时不得编造得分 / 支持率');
  // 不可测原因必须是「被前方遮挡 / 后方填充」这类真实几何，不能是「没差异区」。
  assert.ok(detail.skippedCorners.occluded > 0);
  assert.match(out.diagnostics.note, /退回固定三张/);
  // 顶面颜色表面仍然可见（不该被误当成形状可测的证据）：
  assert.ok(detail.parts[0].visiblePoses.length > 0, '埋死圆板的顶面仍然可见');
  assert.equal(detail.skippedCorners.notCovered, 0, '这些角隙在方板假设下确实是实体（是真差异区）');
});

// ── 4. 混合池：埋死候选不计入主目标，边缘候选计入 ─────────────────────────────

test('混合池：只有边缘候选贡献非共线双机位，埋死候选如实记 0 且不被当成失败', () => {
  const base = modelOf([
    P('m-bx0', '3020', 4, [0, 0, 0]),
    P('m-bx1', '3020', 4, [0, 0, 2]),
    P('m-slab0', '3020', 4, [0, 1, 0]),
    P('m-slab1', '3020', 4, [0, 1, 2]),
    P('m-edge', '3024', 4, [0, 2, 0]),
    P('m-mid', '3024', 4, [1, 2, 1]),
  ]);
  const edge = roundCandidate(base, {
    id: 'r-edge', removedIds: ['m-edge'], added: [P('r-e', '4073', 4, [0, 2, 0])],
  });
  const mid = roundCandidate(base, {
    id: 'r-mid', removedIds: ['m-mid'], added: [P('r-m', '4073', 4, [1, 2, 1])],
  });
  const out = planRoundRetakes({ model: base, catalog: CATALOG, grid: makeGrid(), candidates: [edge, mid] });

  assert.equal(out.diagnostics.counts.qualified, 2);
  const byId = new Map(out.diagnostics.candidates.map((c) => [c.id, c]));
  assert.ok(byId.get('r-edge').measurablePoses.length >= 2);
  assert.deepEqual(byId.get('r-mid').measurablePoses, []);
  assert.equal(out.diagnostics.selection.values.candidateTwoView, 1);
  assert.equal(out.diagnostics.selection.values.candidateOneView, 1);
  const measurable = out.diagnostics.candidates.map((c) => c.measurablePoses);
  assert.equal(maxTwoViewOverAllTriples(measurable), out.diagnostics.selection.values.candidateTwoView);
});

// ── 5. 确定性、入参不变、与候选 id 名称无关 ───────────────────────────────────

test('确定性：重复调用结果一致，冻结的入参不被修改，改候选 id 不影响机位选择', () => {
  const { base, candidate } = edgeFixture();
  const input = deepFreeze({ model: base, catalog: CATALOG, grid: makeGrid(), candidates: [candidate] });
  const snapshot = JSON.stringify(input);
  const first = planRoundRetakes(input);
  const second = planRoundRetakes(input);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(input), snapshot, '规划器不得修改入参');

  // 与候选 id / 件 id 名称无关（同一几何，换名字）。
  const renamedBase = modelOf(base.parts.map((p) => ({ ...p, id: `x-${p.id}` })));
  const renamedCand = roundCandidate(renamedBase, {
    id: 'zzz-other-name', removedIds: ['x-e-top'], added: [P('another-round-id', '4073', 4, [0, 2, 0])],
  });
  const renamed = planRoundRetakes({
    model: renamedBase, catalog: CATALOG, grid: makeGrid(), candidates: [renamedCand],
  });
  assert.deepEqual(renamed.planned, first.planned);
  assert.deepEqual(renamed.fixed, first.fixed);
  assert.equal(renamed.diagnostics.selection.values.candidateTwoView, first.diagnostics.selection.values.candidateTwoView);
});

// ── 6. 不读照片像素：伪造掩膜不改变任何决策 ──────────────────────────────────

test('不读照片像素：colorViews 里放垃圾掩膜 / 彩色图，结果逐字段相同', () => {
  const { base, candidate } = edgeFixture();
  const junkViews = [
    {
      photoId: 'fake-1', w: 64, h: 64,
      mask: new Uint8Array(64 * 64).fill(1), colorImg: new Uint8Array(3 * 64 * 64).fill(7),
      cam: { dir: [0, 1, 0] },
    },
    {
      photoId: 'fake-2', w: 64, h: 64,
      mask: new Uint8Array(64 * 64), colorImg: new Uint8Array(4 * 64 * 64).fill(255),
      cam: { dir: [1, 0, 0] },
    },
  ];
  const clean = planRoundRetakes({ model: base, catalog: CATALOG, grid: makeGrid(), candidates: [candidate] });
  const noisy = planRoundRetakes({
    model: base, catalog: CATALOG, grid: makeGrid({ colorViews: junkViews }), candidates: [candidate],
  });
  assert.deepEqual(noisy, clean);
});

// ── 7. 显式错误与「不当目标」的候选 ─────────────────────────────────────────

test('空候选池：两个数组都为空并标注不适用', () => {
  const { base } = edgeFixture();
  const out = planRoundRetakes({ model: base, catalog: CATALOG, grid: makeGrid(), candidates: [] });
  assert.deepEqual(out.fixed, []);
  assert.deepEqual(out.planned, []);
  assert.equal(out.diagnostics.applicable, false);
  assert.equal(out.diagnostics.reason, 'no-round-candidates');
  assert.match(out.diagnostics.note, /不适用/);
  assert.deepEqual(out.diagnostics.fixed, [], '不适用的样本里诊断也不得列出固定三张');
});

test('物理不合格的 round 候选不当目标，也不让整份计划崩掉', () => {
  const { base } = edgeFixture();
  const bad = roundCandidate(base, {
    id: 'r-bad', removedIds: ['e-top'], added: [P('r-bad-round', '4073', 4, [0, 2, 0])],
    physical: { valid: false, reasons: ['collision: 与下层件穿模'] },
  });
  const out = planRoundRetakes({ model: base, catalog: CATALOG, grid: makeGrid(), candidates: [bad] });
  assert.deepEqual(out.fixed, []);
  assert.deepEqual(out.planned, []);
  assert.equal(out.diagnostics.applicable, false);
  assert.equal(out.diagnostics.reason, 'no-qualified-round-candidates');
  assert.equal(out.diagnostics.skipped.length, 1);
  assert.equal(out.diagnostics.skipped[0].reason, 'physical-invalid');
  assert.match(out.diagnostics.skipped[0].detail, /collision/);
});

test('几何不认识的替换（新增件非圆板 / 圆板格不对应）被跳过并给出原因', () => {
  const { base } = edgeFixture();
  const notRound = roundCandidate(base, {
    id: 'r-not-round', removedIds: ['e-top'], added: [P('p1', '3024', 4, [0, 2, 0])],
  });
  const wrongCell = roundCandidate(base, {
    id: 'r-wrong-cell', removedIds: ['e-top'], added: [P('r1', '4073', 4, [2, 2, 0])],
  });
  for (const candidate of [notRound, wrongCell]) {
    const out = planRoundRetakes({ model: base, catalog: CATALOG, grid: makeGrid(), candidates: [candidate] });
    assert.deepEqual(out.planned, []);
    assert.equal(out.diagnostics.applicable, false);
    assert.equal(out.diagnostics.skipped.length, 1);
    assert.ok(['unsupported-part-kind', 'not-round-substitution'].includes(out.diagnostics.skipped[0].reason));
  }
});

test('输入契约错误全部显式抛出，绝不静默降级', () => {
  const { base, candidate } = edgeFixture();
  const good = { model: base, catalog: CATALOG, grid: makeGrid(), candidates: [candidate] };
  assert.doesNotThrow(() => planRoundRetakes(good));

  assert.throws(() => planRoundRetakes({ ...good, model: null }), /invalid-input/);
  assert.throws(() => planRoundRetakes({ ...good, model: { parts: [] } }), /invalid-input/);
  assert.throws(() => planRoundRetakes({ ...good, catalog: {} }), /invalid-input/);
  assert.throws(() => planRoundRetakes({ ...good, grid: { ...DIMS, xStuds: 0 } }), /invalid-input/);
  assert.throws(() => planRoundRetakes({ ...good, candidates: 'nope' }), /invalid-input/);

  // kind 不是 round：调用方违反「只传物理有效 round」的契约。
  assert.throws(
    () => planRoundRetakes({ ...good, candidates: [{ ...candidate, kind: 'variant' }] }),
    /kind 必须是 'round'/,
  );
  // 重复 id。
  assert.throws(
    () => planRoundRetakes({ ...good, candidates: [candidate, { ...candidate }] }),
    /重复/,
  );
  // 未声明的模型改动（候选 model 里多出一个件）。
  const sneaky = {
    ...candidate,
    model: modelOf([...candidate.model.parts, P('sneaky', '3024', 4, [3, 3, 3])]),
  };
  assert.throws(() => planRoundRetakes({ ...good, candidates: [sneaky] }), /undeclared-change/);
  // 未声明地改颜色。
  const recolored = {
    ...candidate,
    model: modelOf(candidate.model.parts.map((p) => (p.id === 'e-axis0' ? { ...p, color: 14 } : p))),
  };
  assert.throws(() => planRoundRetakes({ ...good, candidates: [recolored] }), /undeclared-change/);
  // 缺 removedIds。
  assert.throws(
    () => planRoundRetakes({ ...good, candidates: [{ ...candidate, removedIds: undefined }] }),
    /invalid-input/,
  );
});

// ── 8. 分辨率折算是报告项，不冒充分辨率保证 ─────────────────────────────────

test('320 / 1280 共用同一批机位：只在 1280 上选择，320 只给折算说明', () => {
  const { base, candidate } = edgeFixture();
  const out = planRoundRetakes({ model: base, catalog: CATALOG, grid: makeGrid(), candidates: [candidate] });
  const { basis, samePosesForAllResolutions, at320 } = out.diagnostics.resolution;
  assert.equal(basis, 1280);
  assert.equal(samePosesForAllResolutions, true);
  assert.ok(Math.abs(at320.scaleGap - (320 - 1) / (1280 - 1)) <= 1e-3);
  assert.ok(Math.abs(at320.scaleArea - at320.scaleGap ** 2) <= 1e-3);
  assert.equal(at320.predictedMeasurableCandidatesAt320, null, '不得宣称 320 下同样可测');
  assert.match(at320.note, /不宣称/);
  // 推荐机位只有一份（两个分辨率共用），不是两套。
  assert.equal(out.planned.length, 3);
});

// ── 9. 多格平板 → 逐格 8 颗圆板（真实目录 2×4 平板旋转 90°）────────────────────

test('2×4 平板旋转 90° 换成 8 颗 4073：格位、邻件互挡与逐件表面覆盖都可解释', () => {
  const base = modelOf([
    P('m0', '3024', 4, [0, 0, 0]),
    P('m1', '3024', 4, [1, 1, 0]),
    P('m-top', '3020', 4, [0, 2, 0], 90),
  ]);
  const cells = [];
  for (let z = 0; z < 4; z++) for (let x = 0; x < 2; x++) cells.push([x, 2, z]);
  const added = cells.map(([x, y, z], i) => P(`m-r${i}`, '4073', 4, [x, y, z]));
  const candidate = roundCandidate(base, { id: 'r-eight', removedIds: ['m-top'], added });
  const grid = { xStuds: 6, yPlates: 5, zStuds: 6, colorViews: [], projectVoxelToView: () => [0, 0] };
  const out = planRoundRetakes({ model: base, catalog: CATALOG, grid, candidates: [candidate] });

  assert.equal(out.diagnostics.reason, 'planned-by-exhaustive-geometry');
  assert.equal(out.planned.length, 3);
  const detail = out.diagnostics.candidates[0];
  // 旋转 90° 的 2×4 平板占据 x∈[0,2)、z∈[0,4)（真实 partBoxes 口径）。
  assert.equal(detail.cells.length, 8);
  const got = new Set(detail.cells.map((c) => c.at.join(',')));
  for (const [x, y, z] of cells) assert.ok(got.has(`${x},${y},${z}`), `缺少圆板格 ${x},${y},${z}`);
  // 相邻圆板柱面互挡 / 下方层填充：必须记为不可测，而不是反证。
  assert.ok(detail.skippedCorners.occluded > 0);
  assert.equal(detail.skippedCorners.notCovered, 0);
  // 8 颗圆板逐件都有可见顶面；颜色双视角覆盖按件计数。
  assert.equal(detail.parts.length, 8);
  assert.equal(out.diagnostics.selection.values.partOneView, 8);
  assert.equal(out.diagnostics.selection.values.partTwoView, 8);
  // 形状主目标仍按候选计（一颗候选），不按件数放大。
  assert.equal(out.diagnostics.selection.values.candidateTwoView, 1);
  assert.equal(out.diagnostics.counts.qualified, 1);
});
