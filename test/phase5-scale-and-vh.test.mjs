// Phase 5 包 B 回归
//
// 这些测试钉住 Visual Hull 候选的科学判据和纯照片尺度的诚实边界。
// 体素数只作为诊断信息，不能决定候选胜负。

import test from 'node:test';
import assert from 'node:assert/strict';

import { carveVisualHull } from '../src/core/visual-hull.js';
import {
  chooseVisualHullCandidate,
  silhouetteCoverageKey,
  spanScaleError,
} from '../src/core/convert/vh-scale-policy.js';
import { solveDimensions } from '../src/core/convert/layer-profile.js';
import { buildAutoScaleGate } from '../src/core/convert/photo-baseline.js';
import { evaluateScaleGate } from '../src/core/convert/scale-gate.js';

const TARGET = { xStuds: 8, zStuds: 4, yPlates: 20 };

function candidate(order, span, silhouette, voxelCount) {
  return {
    order,
    span,
    voxelCount,
    silhouette,
    validation: { errors: 0, structuralTotal: 0 },
  };
}

test('Phase 5 B: 结构与 span 相同的候选按外轮廓覆盖和边缘侵蚀确定性并列', () => {
  const eroded = candidate(0, TARGET, {
    minSilhouetteCoverage: 0.84,
    meanSilhouetteCoverage: 0.90,
    maxEdgeErosion: 0.30,
    meanEdgeErosion: 0.18,
  }, 120);
  const preserved = candidate(1, TARGET, {
    minSilhouetteCoverage: 0.96,
    meanSilhouetteCoverage: 0.98,
    maxEdgeErosion: 0.04,
    meanEdgeErosion: 0.02,
  }, 12_000);

  assert.deepEqual(silhouetteCoverageKey(preserved), {
    maxEdgeErosion: 0.04,
    minCoverage: 0.96,
    meanEdgeErosion: 0.02,
    meanCoverage: 0.98,
  });
  assert.equal(chooseVisualHullCandidate([eroded, preserved], TARGET), preserved);
  assert.equal(chooseVisualHullCandidate([preserved, eroded], TARGET), preserved);
});

test('Phase 5 B: errors、结构 warning、span 误差仍优先于轮廓面积和体素数', () => {
  const accurate = candidate(0, TARGET, {
    minSilhouetteCoverage: 0.72,
    maxEdgeErosion: 0.40,
  }, 20);
  const wrongSpan = candidate(1, { xStuds: 4, zStuds: 4, yPlates: 17 }, {
    minSilhouetteCoverage: 1,
    maxEdgeErosion: 0,
  }, 50_000);
  assert.equal(spanScaleError(accurate.span, TARGET), 0);
  assert.equal(chooseVisualHullCandidate([wrongSpan, accurate], TARGET), accurate);

  const structural = candidate(2, TARGET, {
    minSilhouetteCoverage: 1,
    maxEdgeErosion: 0,
  }, 100);
  structural.validation.structuralTotal = 1;
  assert.equal(chooseVisualHullCandidate([structural, accurate], TARGET), accurate);
});

test('Phase 5 B: Visual Hull 审计保留逐视角覆盖、IoU 和边缘侵蚀', () => {
  const W = 96;
  const H = 96;
  const mask = new Uint8Array(W * H).fill(1);
  const views = [
    { photoId: 'front', az: 0, el: 0, mask, w: W, h: H },
    { photoId: 'right', az: 90, el: 0, mask, w: W, h: H },
    { photoId: 'top', az: 0, el: 88, mask, w: W, h: H },
  ];
  const grid = carveVisualHull(views, { xStuds: 8, yPlates: 20, zStuds: 4 }, {
    align: 'ndc',
    minVoteRatio: 1,
  });
  const silhouette = grid.carveAudit.silhouette;
  assert.ok(silhouette);
  assert.equal(silhouette.views.length, 3);
  assert.ok(silhouette.views.every((view) => Number.isFinite(view.silhouetteCoverage)));
  assert.ok(silhouette.views.every((view) => Number.isFinite(view.edgeErosion)));
  assert.ok(Number.isFinite(silhouette.minSilhouetteCoverage));
  assert.ok(Number.isFinite(silhouette.maxEdgeErosion));
  assert.ok(grid.carveAudit.views.every((view) => view.photoId));
});

test('Phase 5 B: auto stud-pitch 只采信双轴可靠周期，单轴证据回退比例基准', () => {
  const modelSpan = {
    xStuds: 8,
    zStuds: 4,
    yPlates: 20,
    yStuds: 8,
    aspect: { xy: 1, zy: 0.5, xz: 2 },
  };
  const result = solveDimensions(modelSpan, {
    targetXY: 1,
    targetZY: 0.5,
    targetXZ: 2,
  }, {
    dimsBase: 'auto',
    orthoMask: {
      mask: new Uint8Array(64 * 64).fill(1),
      w: 64,
      h: 64,
      degraded: false,
    },
  });
  assert.equal(result.targets.base, 'yPlates');
  assert.ok(['no-pitch', 'aspect-mismatch', 'low-confidence-pitch', 'single-axis-period'].includes(
    result.targets.baseFallback,
  ));
});

test('Phase 5 B: baseline-proportional 不被伪造为绝对尺度锚点', () => {
  const diag = { solvedDimensions: TARGET, visualHull: { parts: [] } };
  const gate = buildAutoScaleGate({
    diag,
    catalog: { parts: {} },
    scaleAnchor: {
      anchor: 'baseline-proportional',
      dims: { ...TARGET },
      axes: ['xStuds', 'zStuds', 'yPlates'],
    },
  });
  assert.equal(gate.anchor, 'baseline-proportional');
  assert.equal(gate.absoluteScaleVerified, false);
  assert.equal(gate.checks.length, 1);
  assert.equal(evaluateScaleGate({ reconstructed: TARGET, expected: TARGET }).ok, true);
});
