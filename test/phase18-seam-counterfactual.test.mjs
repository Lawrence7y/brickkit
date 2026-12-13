// Phase 18-D / 任务 D3：纯内存合成图像与夹具验证 `tools/seam-counterfactual.mjs`。
// 不读历史 out、真值、评分报告或具体样本；全部像素与几何均为内存合成。
import test from 'node:test';
import assert from 'node:assert/strict';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { replayCandidates } from '../tools/candidate-replay.mjs';
import { inspectCandidateSeams } from '../tools/seam-visibility.mjs';
import { measureSeamProfile } from '../tools/seam-profile.mjs';
import { selectBySeams } from '../tools/seam-selection.mjs';
import { assessSeamAlternatives } from '../tools/seam-counterfactual.mjs';
import { CATALOG as catalog, cellsOf, PLATE } from './helpers/structure-fixture.mjs';

const W = 160;
const H = 160;
const BASE_RGB = [175, 170, 165]; // 中灰暖色（L* ≈ 70），便于控制暗谷深度

const part = (id, code, x = 0, y = 0, z = 0, rot = 0) => ({
  id, part: code, at: [x, y, z], color: 4, rot, step: y === 0 ? 1 : 2,
});

/** 构造带合成像素着色回调的相机视图。 */
function makeView(photoId, dir, project, { channels = 3, paint = null, maskFn = null } = {}) {
  const norm = Math.hypot(dir[0], dir[1], dir[2]);
  const unit = [dir[0] / norm, dir[1] / norm, dir[2] / norm];
  const mask = new Uint8Array(W * H).fill(1);
  const colorImg = new Uint8Array(W * H * channels);
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      const p = py * W + px;
      if (maskFn && !maskFn(px, py)) mask[p] = 0;
      const rgb = paint ? paint(px, py, BASE_RGB) : BASE_RGB;
      const idx = p * channels;
      colorImg[idx] = Math.max(0, Math.min(255, Math.round(rgb[0])));
      colorImg[idx + 1] = Math.max(0, Math.min(255, Math.round(rgb[1])));
      colorImg[idx + 2] = Math.max(0, Math.min(255, Math.round(rgb[2])));
      if (channels === 4) colorImg[idx + 3] = rgb[3] ?? 255;
    }
  }
  return { photoId, cam: { dir: unit }, w: W, h: H, mask, colorImg, project };
}

/** 构造标准两视角非共线机位：正视（看 side-z+）+ 顶视（看 top），单格均投影约 24px。 */
function frontProject(shiftX = 0) {
  // x ∈ [0..4] → u ∈ [32..128] (24 px/stud); y ∈ [0..1.2] → v ∈ [116..87.2] (9.6 px/plate)
  return (x, y, z) => [32 + (x + shiftX) * 24 + z * 0, 116 - y * 24];
}

function topProject(shiftX = 0) {
  // x ∈ [0..4] → u ∈ [32..128] (24 px/stud); z ∈ [0..2] → v ∈ [48..96] (24 px/stud)
  return (x, y, z) => [32 + (x + shiftX) * 24, 48 + z * 24];
}

function obliqueProject(shiftX = 0, roll = 0) {
  // 侧斜视（看 side-z+，带 z 深度分量与可选微小滚转），与 front / top 均非共线
  return (x, y, z) => [32 + (x + shiftX) * 22 + z * 6 + y * roll, 114 - y * 24 + z * 5];
}

/** 在指定竖直像素线 xCenter 上叠加高斯暗谷（返回新 RGB）。 */
function applyGaussianDark(rgb, px, xCenter, dropRgb, sigma = 1.0) {
  const dx = px - xCenter;
  const g = Math.exp(-(dx * dx) / (2 * sigma * sigma));
  return [rgb[0] - dropRgb * g, rgb[1] - dropRgb * g, rgb[2] - dropRgb * g, rgb[3] ?? 255];
}

/** 构造单层 1×4 砖被拆为 1×2 + 1×2（或底层被上层压住）的标准场景，不走重放或走重放皆可。 */
function buildSingleCourseSplit({
  views,
  dims = { xStuds: 4, yPlates: 3, zStuds: 2 },
  before = [part('b0', '3010', 0, 0, 0)],
  after = [part('s1', '3004', 0, 0, 0), part('s2', '3004', 2, 0, 0)],
  kind = 'split',
  physicalValid = true,
  candidateId = 'cand-split',
  rowEligible = true,
} = {}) {
  const grid = new VoxelGrid(dims);
  for (const p of before) for (const cell of cellsOf(p)) grid.set(...cell, 1);
  grid.colorViews = views;
  grid.projectVoxelToView = (x, y, z, view, round = Math.round) => view.project(x, y, z).map(round);

  const baseline = { format: 'brickbuild', parts: before };
  const candidate = {
    id: candidateId,
    kind,
    model: { format: 'brickbuild', parts: after },
    removedIds: before.map((p) => p.id),
    addedIds: after.map((p) => p.id),
    physical: { valid: physicalValid, reasons: physicalValid ? [] : ['overlap'] },
  };
  const replay = {
    baseline,
    selected: baseline,
    search: { attempted: 1, examined: 1, accepted: 0, rejected: {} },
    candidates: [candidate],
  };
  const rows = [{
    id: candidateId,
    eligible: rowEligible,
    reason: rowEligible ? 'supported' : 'insufficient-independent-views',
    score: rowEligible ? 0.8 : 0,
    groups: [],
  }];
  return { replay, grid, catalog, rows };
}

/** 确定性伪随机噪声（无全局状态）。 */
function hashNoise(px, py) {
  const n = Math.sin(px * 12.9898 + py * 78.233) * 43758.5453;
  return (n - Math.floor(n)) * 2 - 1;
}

// ───────────────────────── 1. 正控：端到端真实窄缝 ─────────────────────────

test('正控：完整重放 + B3 + 反事实检验通过清晰多视角窄缝，且强缝得分高于含噪/偏移缝', () => {
  // 两层砖：底层 1×4 (3010) 被上层 1×4 (3010) 压住，底层拆成两颗 1×2 (3004) 物理合法。
  // 上层遮住底层 top，故用两个非共线前斜视角（dir 点积约 0.56 ≤ 0.9）观察底层 side-z+。
  const dims = { xStuds: 4, yPlates: 6, zStuds: 2 };
  const before = [part('bot', '3010', 0, 0, 0), part('top', '3010', 0, 3, 0)];
  const projL = (x, y, z) => [28 + x * 24 + z * 5, 130 - y * 24 + z * 4];
  const projR = (x, y, z) => [34 + x * 24 - z * 5, 130 - y * 24 + z * 4];
  // 真实新缝位于 x = 2, y ∈ [0, 3*PLATE], z = 1 (side-z+)
  const seamXL = projL(2, 0, 1)[0]; // 81
  const seamXR = projR(2, 0, 1)[0]; // 77
  const yBotMin = 130 - 3 * PLATE * 24 + 4; // 底层顶边 v ≈ 105.2

  const makePair = (drop, noiseAmp, shiftPx = 0) => [
    makeView('left_oblique', [-0.55, 0.25, 0.80], projL, {
      paint: (px, py, base) => {
        // 平滑方向光照 + 可选噪声；仅在底层区域画 x=2 处真实竖直窄缝
        const grad = (px - 80) * 0.12;
        const n = noiseAmp * hashNoise(px, py);
        let rgb = [base[0] + grad + n, base[1] + grad + n, base[2] + grad + n];
        if (py >= yBotMin - 2) rgb = applyGaussianDark(rgb, px, seamXL + shiftPx, drop, 1.0);
        return rgb;
      },
    }),
    makeView('right_oblique', [0.55, 0.25, 0.80], projR, {
      channels: 4, // 同时验证 RGBA 4 通道
      paint: (px, py, base) => {
        const grad = (80 - px) * 0.10;
        const n = noiseAmp * hashNoise(px, py);
        let rgb = [base[0] + grad + n, base[1] + grad + n, base[2] + grad + n, 255];
        if (py >= yBotMin - 2) rgb = applyGaussianDark(rgb, px, seamXR + shiftPx, drop, 1.0);
        return rgb;
      },
    }),
  ];

  const runPipeline = (views) => {
    const grid = new VoxelGrid(dims);
    for (const p of before) for (const cell of cellsOf(p)) grid.set(...cell, 1);
    grid.colorViews = views;
    grid.projectVoxelToView = (x, y, z, view, round = Math.round) => view.project(x, y, z).map(round);
    const replay = replayCandidates({ model: { format: 'brickbuild', parts: before }, catalog, grid });
    const sel = selectBySeams({ replay, catalog, grid, inspectCandidateSeams, measureSeamProfile });
    const assessed = assessSeamAlternatives({ replay, grid, catalog, rows: sel.rows });
    return { replay, sel, assessed };
  };

  const clean = runPipeline(makePair(75, 0, 0));
  const splitIdx = clean.replay.candidates.findIndex((c) => c.kind === 'split'
    && c.physical.valid && c.removedIds.includes('bot')
    && c.addedIds.length === 2
    && c.model.parts.some((p) => p.at[0] === 2 && p.at[1] === 0 && p.part === '3004'));
  assert.ok(splitIdx >= 0, '重放应包含底层 1×4 → 两颗 1×2 的合法拆分候选');
  assert.equal(clean.sel.rows[splitIdx].eligible, true, 'B3 应对清晰多视角窄缝放行');
  assert.equal(clean.assessed.length, clean.sel.rows.length);
  assert.deepEqual(clean.assessed.map((r) => r.id), clean.sel.rows.map((r) => r.id));

  const cleanHit = clean.assessed[splitIdx];
  assert.equal(cleanHit.valid, true, `清晰多视角窄缝应通过，实际: ${JSON.stringify(cleanHit)}`);
  assert.equal(cleanHit.reason, 'counterfactual-supported');
  assert.ok(cleanHit.score > 0.65 && cleanHit.score <= 1, `得分应显著高，实际=${cleanHit.score}`);
  assert.equal(cleanHit.diagnostics.corroboratingViews, 2);
  assert.deepEqual(clean.assessed, JSON.parse(JSON.stringify(clean.assessed)));

  // 含轻微噪声与一致 1px 偏移的真实窄缝同样应通过，且分数低于纯净强缝
  const noisy = runPipeline(makePair(42, 4, 1.0));
  const noisyHit = noisy.assessed[splitIdx];
  assert.equal(noisyHit.valid, true, `含轻噪窄缝仍应通过，实际: ${JSON.stringify(noisyHit)}`);
  assert.ok(noisyHit.score > 0 && noisyHit.score < cleanHit.score,
    `纯净强缝 (${cleanHit.score}) 应高于弱/含噪偏移缝 (${noisyHit.score})`);

  // 1×2 砖拆成两颗 1×1 时，±1 格处存在真实相邻砖缝（x=0 与 x=2），不应误触发平行控制线拒绝
  const u0 = frontProject()(0, 0, 1)[0]; // 32
  const u1 = frontProject()(1, 0, 1)[0]; // 56 (预测新缝)
  const u2 = frontProject()(2, 0, 1)[0]; // 80
  const paintWithRealNeighbors = (px, _py, base) => {
    let rgb = applyGaussianDark(base, px, u1, 75, 1.0);
    rgb = applyGaussianDark(rgb, px, u0, 75, 1.0);
    return applyGaussianDark(rgb, px, u2, 75, 1.0);
  };
  const [r1x2] = assessSeamAlternatives(buildSingleCourseSplit({
    before: [part('b12', '3004', 0, 0, 0)],
    after: [part('c0', '3005', 0, 0, 0), part('c1', '3005', 1, 0, 0)],
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: paintWithRealNeighbors }),
      makeView('top', [0, 1, 0], topProject(), { paint: paintWithRealNeighbors }),
    ],
  }));
  assert.equal(r1x2.valid, true, `±1 格处的真实邻砖外缝不应误杀 1×2→两颗 1×1 拆分，实际: ${JSON.stringify(r1x2)}`);
});

// ───────────────────────── 2. 无缝（平面 & 平滑光照渐变 & 三视角反证）─────────────────────────

test('无缝反证：纯平面与平滑光照渐变均被 H0 否决，第三视角无缝亦一票否决', () => {
  // 2a) 纯平面无缝
  const flatViews = [
    makeView('front', [0, 0, 1], frontProject()),
    makeView('top', [0, 1, 0], topProject()),
  ];
  const [rFlat] = assessSeamAlternatives(buildSingleCourseSplit({ views: flatViews }));
  assert.equal(rFlat.valid, false);
  assert.equal(rFlat.score, 0);
  assert.equal(rFlat.reason, 'seamless-refuted');

  // 2b) 平滑线性光照渐变（无任何缝，但全剖面亮度变化 > 8 L*）
  const gradViews = [
    makeView('front', [0, 0, 1], frontProject(), {
      paint: (px, _py, base) => [base[0] + (px - 80) * 0.4, base[1] + (px - 80) * 0.4, base[2] + (px - 80) * 0.4],
    }),
    makeView('top', [0, 1, 0], topProject(), {
      paint: (px, _py, base) => [base[0] + (px - 80) * 0.4, base[1] + (px - 80) * 0.4, base[2] + (px - 80) * 0.4],
    }),
  ];
  const [rGrad] = assessSeamAlternatives(buildSingleCourseSplit({ views: gradViews }));
  assert.equal(rGrad.valid, false);
  assert.equal(rGrad.score, 0);
  assert.equal(rGrad.reason, 'seamless-refuted');

  // 2c) front 与 oblique 有清晰暗线，但 top 清晰无缝 → 被 top 的 H0 反证否决
  const seamU = frontProject()(2, 0, 1)[0]; // 80
  const obU = obliqueProject()(2, 0, 1)[0]; // 82
  const mixedViews = [
    makeView('front', [0, 0, 1], frontProject(), { paint: (px, _py, b) => applyGaussianDark(b, px, seamU, 75, 1.0) }),
    makeView('oblique', [0.6, 0.2, 0.77], obliqueProject(), { paint: (px, _py, b) => applyGaussianDark(b, px, obU, 75, 1.0) }),
    makeView('top', [0, 1, 0], topProject()), // 无缝
  ];
  const [rMixed] = assessSeamAlternatives(buildSingleCourseSplit({ views: mixedViews }));
  assert.equal(rMixed.valid, false);
  assert.equal(rMixed.score, 0);
  assert.equal(rMixed.reason, 'seamless-refuted');
});

// ───────────────────────── 3. 平行纹理、周期条纹与实际相邻接缝混淆 ─────────────────────────

test('平行纹理与邻缝混淆：周期平行条纹、偏移邻缝、窗外邻缝拖尾与双线竞争一律拒绝', () => {
  const seamU = frontProject()(2, 0, 1)[0]; // 80

  // 3a) 均匀周期平行条纹（间距 6px，其中一条恰好落在预测缝 x=80 上）
  const stripePaint = (px, _py, base) => {
    let rgb = base;
    for (let k = -4; k <= 4; k++) rgb = applyGaussianDark(rgb, px, seamU + k * 6, 65, 0.9);
    return rgb;
  };
  const [rStripes] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: stripePaint }),
      makeView('top', [0, 1, 0], topProject(), { paint: stripePaint }),
    ],
  }));
  assert.equal(rStripes.valid, false);
  assert.equal(rStripes.score, 0);
  assert.equal(rStripes.reason, 'parallel-control-rival');

  // 3b) 实际相邻接缝落入对照区（x=80 无缝，真缝在 +7px 处）
  const adjCtrlPaint = (px, _py, base) => applyGaussianDark(base, px, seamU + 7, 75, 1.0);
  const [rAdjCtrl] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: adjCtrlPaint }),
      makeView('top', [0, 1, 0], topProject(), { paint: adjCtrlPaint }),
    ],
  }));
  assert.equal(rAdjCtrl.valid, false);
  assert.equal(rAdjCtrl.score, 0);

  // 3c) 实际相邻接缝落在搜索窗外缘（searchR = 0.16*24 = 3.84px，真缝在 +4.5px 处制造边界拖尾）
  const adjEdgePaint = (px, _py, base) => applyGaussianDark(base, px, seamU + 4.5, 75, 1.1);
  const [rAdjEdge] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: adjEdgePaint }),
      makeView('top', [0, 1, 0], topProject(), { paint: adjEdgePaint }),
    ],
  }));
  assert.equal(rAdjEdge.valid, false);
  assert.equal(rAdjEdge.score, 0);
  assert.equal(rAdjEdge.reason, 'offset-out-of-range');

  // 3d) 预测缝与邻近平行控制线同时存在等强暗线（无法独有归因）
  const dualPaint = (px, _py, base) => {
    let rgb = applyGaussianDark(base, px, seamU, 70, 1.0);
    return applyGaussianDark(rgb, px, seamU + 6.5, 65, 1.0);
  };
  const [rDual] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: dualPaint }),
      makeView('top', [0, 1, 0], topProject(), { paint: dualPaint }),
    ],
  }));
  assert.equal(rDual.valid, false);
  assert.equal(rDual.score, 0);
  assert.equal(rDual.reason, 'parallel-control-rival');
});

// ───────────────────────── 4. 跨层暗边、斜边、色阶、宽阴影与局部单段暗斑 ─────────────────────────

test('跨层暗边、斜向暗线、色块阶跃、宽暗带与局部单段暗斑一律拒绝', () => {
  const seamU = frontProject()(2, 0, 1)[0]; // 80

  // 4a) 水平跨层暗边（垂直于侧视砖缝的水平暗线，贯穿整个宽度）
  const horizPaint = (_px, py, base) => {
    // 底层三片水平边界分别在 v = 116, 106.4, 96.8, 87.2
    let minD = Infinity;
    for (const row of [116, 106.4, 96.8, 87.2, 101.5]) minD = Math.min(minD, Math.abs(py - row));
    const g = Math.exp(-(minD * minD) / 2);
    return [base[0] - 80 * g, base[1] - 80 * g, base[2] - 80 * g];
  };
  const [rHoriz] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: horizPaint }),
      makeView('top', [0, 1, 0], topProject(), { paint: horizPaint }),
    ],
  }));
  assert.equal(rHoriz.valid, false);
  assert.equal(rHoriz.score, 0);

  // 4b) 斜向暗线（沿缝方向偏移随 v 漂移）
  const obliqueLinePaint = (px, py, base) => applyGaussianDark(base, px, seamU + (py - 80) * 0.45, 75, 1.0);
  const [rOblique] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: obliqueLinePaint }),
      makeView('top', [0, 1, 0], topProject(), { paint: obliqueLinePaint }),
    ],
  }));
  assert.equal(rOblique.valid, false);
  assert.equal(rOblique.score, 0);

  // 4c) 色阶 / 阴影边界（左侧暗、右侧亮）
  const stepPaint = (px, _py, base) => (px < seamU ? [base[0] - 35, base[1] - 35, base[2] - 35] : base);
  const [rStep] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: stepPaint }),
      makeView('top', [0, 1, 0], topProject(), { paint: stepPaint }),
    ],
  }));
  assert.equal(rStep.valid, false);
  assert.equal(rStep.score, 0);
  assert.equal(rStep.reason, 'step-or-shading-edge');

  // 4d) 宽暗带（sigma = 4px，FWHM ≈ 9.4px，非窄砖缝）
  const widePaint = (px, _py, base) => applyGaussianDark(base, px, seamU, 75, 4.0);
  const [rWide] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: widePaint }),
      makeView('top', [0, 1, 0], topProject(), { paint: widePaint }),
    ],
  }));
  assert.equal(rWide.valid, false);
  assert.equal(rWide.score, 0);
  assert.equal(rWide.reason, 'wide-dark-band');

  // 4e) 局部单段暗斑：仅在最底片 y=0（v ∈ [106.4, 116]）画暗线，y=1,2 完全无缝
  const spotOnlyY0 = (px, py, base) => (py >= 106.4 ? applyGaussianDark(base, px, seamU, 75, 1.0) : base);
  const [rSpot] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: spotOnlyY0 }),
      makeView('top', [0, 1, 0], topProject(), { paint: (px, _py, b) => applyGaussianDark(b, px, seamU, 75, 1.0) }),
    ],
  }));
  assert.equal(rSpot.valid, false);
  assert.equal(rSpot.score, 0);
  assert.equal(rSpot.reason, 'seamless-refuted');

  // 4f) 局部单段暗斑 + 其余两片含噪（非 seamless，仅 1/3 段支持 → partial-unit-support）
  const spotWithNoisyUpper = (px, py, base) => {
    if (py >= 106.4) return applyGaussianDark(base, px, seamU, 75, 1.0);
    const n = 18 * hashNoise(px, py);
    return [base[0] + n, base[1] + n, base[2] + n];
  };
  const [rPartialUnit] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: spotWithNoisyUpper }),
      makeView('top', [0, 1, 0], topProject(), { paint: (px, _py, b) => applyGaussianDark(b, px, seamU, 75, 1.0) }),
    ],
  }));
  assert.equal(rPartialUnit.valid, false);
  assert.equal(rPartialUnit.score, 0);
  assert.equal(rPartialUnit.reason, 'insufficient-independent-views');

  // 4g) 同视角多段横向偏移分裂（y=0 在 +2.5px，y=1,2 在 -2.5px → unit-offset-mismatch）
  const splitUnitOffset = (px, py, base) => {
    const xPos = py >= 106.4 ? seamU + 2.5 : seamU - 2.5;
    return applyGaussianDark(base, px, xPos, 75, 1.0);
  };
  const [rUnitMismatch] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: splitUnitOffset }),
      makeView('top', [0, 1, 0], topProject(), { paint: (px, _py, b) => applyGaussianDark(b, px, seamU, 75, 1.0) }),
    ],
  }));
  assert.equal(rUnitMismatch.valid, false);
  assert.equal(rUnitMismatch.score, 0);
  assert.equal(rUnitMismatch.reason, 'insufficient-independent-views');

  // 4h) 亮高光线（极性相反，绝不当成暗砖缝）
  const brightPaint = (px, _py, base) => applyGaussianDark(base, px, seamU, -65, 1.0);
  const [rBright] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: brightPaint }),
      makeView('top', [0, 1, 0], topProject(), { paint: brightPaint }),
    ],
  }));
  assert.equal(rBright.valid, false);
  assert.equal(rBright.score, 0);
});

// ───────────────────────── 5. 错误机位、单视角、共线视角与弱对比 ─────────────────────────

test('错误机位：跨视角 3D 偏移矛盾或投影错位时拒绝', () => {
  const seamU = frontProject()(2, 0, 1)[0]; // 80
  // 5a) 两视角各自在搜索窗内看到窄暗线，但 3D 世界偏移方向相反（+2.6px vs -2.6px → 差 0.217 格 > 0.14）
  const [rMismatch] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: (px, _py, b) => applyGaussianDark(b, px, seamU + 2.6, 75, 1.0) }),
      makeView('top', [0, 1, 0], topProject(), { paint: (px, _py, b) => applyGaussianDark(b, px, seamU - 2.6, 75, 1.0) }),
    ],
  }));
  assert.equal(rMismatch.valid, false);
  assert.equal(rMismatch.score, 0);
  assert.equal(rMismatch.reason, 'cross-view-offset-mismatch');

  // 5b) 第二机位标定错位（模型投影整体偏 +0.35 格），导致第二视角落不到真缝上
  const [rWrongPose] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: (px, _py, b) => applyGaussianDark(b, px, seamU, 75, 1.0) }),
      makeView('top_wrong', [0, 1, 0], topProject(+0.35), { paint: (px, _py, b) => applyGaussianDark(b, px, seamU, 75, 1.0) }),
    ],
  }));
  assert.equal(rWrongPose.valid, false);
  assert.equal(rWrongPose.score, 0);
});

test('单视角、正背共线视角与弱对比均不可作为充分证据', () => {
  const seamU = frontProject()(2, 0, 1)[0]; // 80
  const seamPaint = (px, _py, base) => applyGaussianDark(base, px, seamU, 75, 1.0);

  // 6a) 单视角（即便 3 片高有 3 段可测观测，也只有 1 张照片）
  const [rSingle] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [makeView('front', [0, 0, 1], frontProject(), { paint: seamPaint })],
  }));
  assert.equal(rSingle.valid, false);
  assert.equal(rSingle.score, 0);
  assert.equal(rSingle.reason, 'insufficient-independent-views');

  // 6b) 正背共线视角（front [0,0,1] + back [0,0,-1]，|dot| = 1.0 > 0.90）
  const backProj = (x, y) => [128 - x * 24, 116 - y * 24];
  const backU = backProj(2, 0)[0]; // 80
  const [rCollinear] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: seamPaint }),
      makeView('back', [0, 0, -1], backProj, { paint: (px, _py, b) => applyGaussianDark(b, px, backU, 75, 1.0) }),
    ],
  }));
  assert.equal(rCollinear.valid, false);
  assert.equal(rCollinear.score, 0);
  assert.equal(rCollinear.reason, 'collinear-views');

  // 6c) 弱对比（ΔRGB = 10 → ΔL* ≈ 3.4 < 5.5）
  const weakPaint = (px, _py, base) => applyGaussianDark(base, px, seamU, 10, 1.0);
  const [rWeak] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: weakPaint }),
      makeView('top', [0, 1, 0], topProject(), { paint: weakPaint }),
    ],
  }));
  assert.equal(rWeak.valid, false);
  assert.equal(rWeak.score, 0);
  assert.equal(rWeak.reason, 'weak-contrast');
});

// ───────────────────────── 6. 成组独立缝、遮挡与掩膜边界 ─────────────────────────

test('成组独立缝：双缝拆分须两条缝各自独立过关，缺一条即整体拒绝', () => {
  // 1×4 砖 (3010) 拆为 1×1 (3005) + 1×2 (3004) + 1×1 (3005) → 两条独立缝 x=1 和 x=3
  const after3 = [part('a', '3005', 0, 0, 0), part('b', '3004', 1, 0, 0), part('c', '3005', 3, 0, 0)];
  const u1 = frontProject()(1, 0, 1)[0]; // 56
  const u3 = frontProject()(3, 0, 1)[0]; // 104

  const bothPaint = (px, _py, base) => applyGaussianDark(applyGaussianDark(base, px, u1, 75, 1.0), px, u3, 75, 1.0);
  const [rBoth] = assessSeamAlternatives(buildSingleCourseSplit({
    after: after3,
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: bothPaint }),
      makeView('top', [0, 1, 0], topProject(), { paint: bothPaint }),
    ],
  }));
  assert.equal(rBoth.valid, true);
  assert.equal(rBoth.diagnostics.groupCount, 2);
  assert.equal(rBoth.diagnostics.supportedGroups, 2);
  assert.ok(rBoth.score > 0.6);

  // 仅画 x=1 的缝，x=3 为无缝 → 必须整条拒绝，不能靠第一条缝放行
  const onePaint = (px, _py, base) => applyGaussianDark(base, px, u1, 75, 1.0);
  const [rOne] = assessSeamAlternatives(buildSingleCourseSplit({
    after: after3,
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: onePaint }),
      makeView('top', [0, 1, 0], topProject(), { paint: onePaint }),
    ],
  }));
  assert.equal(rOne.valid, false);
  assert.equal(rOne.score, 0);
  assert.equal(rOne.diagnostics.groupCount, 2);
  assert.equal(rOne.diagnostics.supportedGroups, 1);
});

test('尊重掩膜与遮挡：一视角被掩膜裁掉或被前方体素遮挡后退回单视角而拒绝；部分片遮挡仍可通过', () => {
  const seamU = frontProject()(2, 0, 1)[0]; // 80
  const seamPaint = (px, _py, base) => applyGaussianDark(base, px, seamU, 75, 1.0);

  // 掩膜在 top 视角裁掉缝区 → 仅剩 front 单视角 → 拒绝
  const [rMasked] = assessSeamAlternatives(buildSingleCourseSplit({
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: seamPaint }),
      makeView('top', [0, 1, 0], topProject(), {
        paint: seamPaint,
        maskFn: (px) => Math.abs(px - seamU) > 3, // 缝中心在掩膜外
      }),
    ],
  }));
  assert.equal(rMasked.valid, false);
  assert.equal(rMasked.score, 0);
  assert.equal(rMasked.reason, 'insufficient-independent-views');

  // 仅遮挡 front 视角最底片 y=0（在前方 z=2, y=0 放遮挡体素），y=1,2 仍可见 → 与 top 构成双视角通过
  const scene = buildSingleCourseSplit({
    dims: { xStuds: 4, yPlates: 3, zStuds: 3 },
    views: [
      makeView('front', [0, 0, 1], frontProject(), { paint: seamPaint }),
      makeView('top', [0, 1, 0], topProject(), { paint: seamPaint }),
    ],
  });
  scene.grid.set(2, 0, 2, 1);
  const [rPartialOcc] = assessSeamAlternatives(scene);
  assert.equal(rPartialOcc.valid, true, `单段被遮挡时其余可见段应仍能支撑，实际: ${JSON.stringify(rPartialOcc)}`);
});

// ───────────────────────── 7. B3 门禁、物理无效、非 split、按 id 对齐、Object.create 与输入不变性 ─────────────────────────

test('绝不放行 B3 拒绝者 / 物理无效 / 非 split；按 id 严格对齐 rows 顺序', () => {
  const seamU = frontProject()(2, 0, 1)[0]; // 80
  const seamPaint = (px, _py, base) => applyGaussianDark(base, px, seamU, 75, 1.0);
  const views = [
    makeView('front', [0, 0, 1], frontProject(), { paint: seamPaint }),
    makeView('top', [0, 1, 0], topProject(), { paint: seamPaint }),
  ];
  const base = buildSingleCourseSplit({ views });
  const goodCand = base.replay.candidates[0];

  const replay = {
    ...base.replay,
    candidates: [
      { ...goodCand, id: 'c-valid-split' },
      { ...goodCand, id: 'c-b3-rejected' }, // 像素完全清晰，但 B3 给了 eligible: false
      { ...goodCand, id: 'c-phys-invalid', physical: { valid: false, reasons: ['seam-disconnected'] } },
      { ...goodCand, id: 'c-not-split', kind: 'retile' },
    ],
  };
  // 故意打乱 rows 顺序并加入未知 id
  const rows = [
    { id: 'c-not-split', eligible: true, reason: 'supported', score: 0.9, groups: [] },
    { id: 'c-b3-rejected', eligible: false, reason: 'flat-refuted', score: 0, groups: [] },
    { id: 'c-missing', eligible: true, reason: 'supported', score: 0.9, groups: [] },
    { id: 'c-valid-split', eligible: true, reason: 'supported', score: 0.85, groups: [] },
    { id: 'c-phys-invalid', eligible: true, reason: 'supported', score: 0.9, groups: [] },
  ];

  const out = assessSeamAlternatives({ replay, grid: base.grid, catalog, rows });
  assert.equal(out.length, rows.length);
  assert.deepEqual(out.map((r) => r.id), rows.map((r) => r.id), '输出顺序必须与 rows 逐项一致');
  assert.deepEqual(out.map((r) => [r.id, r.valid, r.reason]), [
    ['c-not-split', false, 'kind-not-split'],
    ['c-b3-rejected', false, 'b3-ineligible'],
    ['c-missing', false, 'candidate-not-found'],
    ['c-valid-split', true, 'counterfactual-supported'],
    ['c-phys-invalid', false, 'physical-invalid'],
  ]);
  for (const r of out) {
    assert.ok(Number.isFinite(r.score) && r.score >= 0 && r.score <= 1);
    if (!r.valid) assert.equal(r.score, 0);
  }
});

test('兼容 Object.create 继承的非枚举方法与 colorViews，保持确定性与输入完全不可变', () => {
  const seamU = frontProject()(2, 0, 1)[0]; // 80
  const seamPaint = (px, _py, base) => applyGaussianDark(base, px, seamU, 75, 1.0);
  const views = [
    makeView('front', [0, 0, 1], frontProject(), { paint: seamPaint }),
    makeView('top', [0, 1, 0], topProject(), { paint: seamPaint }),
  ];
  const base = buildSingleCourseSplit({ views });

  // 构造原型上全部非枚举的派生 grid（模拟外层以 Object.create 包装原始 VoxelGrid）
  const proto = {};
  for (const key of ['xStuds', 'yPlates', 'zStuds', 'data', 'colorViews']) {
    Object.defineProperty(proto, key, { value: base.grid[key], enumerable: false });
  }
  for (const fn of ['get', 'idx', 'projectVoxelToView']) {
    Object.defineProperty(proto, fn, { value: base.grid[fn].bind(base.grid), enumerable: false });
  }
  const derivedGrid = Object.create(proto);
  assert.deepEqual(Object.keys(derivedGrid), [], '派生网格自身不得有可枚举自有属性');

  const deepFreeze = (obj) => {
    if (!obj || typeof obj !== 'object' || ArrayBuffer.isView(obj) || Object.isFrozen(obj)) return obj;
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
    return obj;
  };
  deepFreeze(base.replay);
  deepFreeze(base.rows);

  const imgBefore = views.map((v) => new Uint8Array(v.colorImg));
  const maskBefore = views.map((v) => new Uint8Array(v.mask));

  const direct = assessSeamAlternatives(base);
  const inherited1 = assessSeamAlternatives({ replay: base.replay, grid: derivedGrid, catalog, rows: base.rows });
  const inherited2 = assessSeamAlternatives({ replay: base.replay, grid: derivedGrid, catalog, rows: base.rows });

  assert.equal(direct[0].valid, true);
  assert.deepEqual(inherited1, direct, 'Object.create 继承网格的结果必须与原始网格完全一致');
  assert.equal(JSON.stringify(inherited2), JSON.stringify(inherited1), '重复调用必须逐字节确定');
  views.forEach((v, i) => {
    assert.deepEqual(v.colorImg, imgBefore[i], '不得修改像素缓冲');
    assert.deepEqual(v.mask, maskBefore[i], '不得修改掩膜缓冲');
  });

  // 边界输入：空 rows 返回空数组，非数组 rows 显式抛 TypeError
  assert.deepEqual(assessSeamAlternatives({ replay: base.replay, grid: derivedGrid, catalog, rows: [] }), []);
  assert.throws(() => assessSeamAlternatives({ replay: base.replay, grid: derivedGrid, catalog, rows: null }), TypeError);
  assert.throws(() => assessSeamAlternatives({}), TypeError);
});
