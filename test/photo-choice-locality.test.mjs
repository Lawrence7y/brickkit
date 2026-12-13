import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { VoxelGrid, fitHullToParts } from '../src/core/visual-hull.js';
import { runVisualHullDiagnosis } from '../src/core/convert/vh-diagnose.js';
import { fitPartsAccurate } from '../src/core/convert/parts/part-accurate-fitter.js';
import { buildChoiceSet, compileChoiceAnswers } from '../src/core/convert/choices/questions.js';

const load = (name) => JSON.parse(readFileSync(new URL(`../catalog/${name}.json`, import.meta.url)));
const catalog = { parts: load('parts').parts, colors: load('colors').colors };
const dims = { xStuds: 2, zStuds: 4, yPlates: 6 };

// 三张正交合成掩膜，顶视可选 T 形。颜色来自掩膜像素，独立于既有照片和模型。
function diagnose(size, observations, sparse = false) {
  const shot = (azimuth, elevation) => {
    const w = (azimuth ? size.zStuds : size.xStuds) * 10 + 20;
    const h = (elevation ? size.zStuds * 10 : size.yPlates * 4) + 20;
    const mask = new Uint8Array(w * h), rgba = new Uint8Array(w * h * 4);
    for (let y = 10; y < h - 10; y++) for (let x = 10; x < w - 10; x++) {
      if (sparse && elevation && y >= 20 && (x < w / 2 - 5 || x >= w / 2 + 5)) continue;
      mask[y * w + x] = 1;
      rgba.set(y < h / 2 ? [200, 30, 20, 255] : [240, 200, 30, 255], 4 * (y * w + x));
    }
    return {
      photo: { id: `v${azimuth}-${elevation}`, kind: 'exterior', azimuth, elevation, roll: 0 },
      maskInfo: { w, h, mask, rgba, degraded: false }, appliedRot90: 0,
    };
  };
  return runVisualHullDiagnosis({
    catalog, dims: size, solvedDimensions: size,
    frontPhotos: [shot(0, 0)], sidePhotos: [shot(90, 0)], topPhotos: [shot(0, 90)],
    opts: { partAccurate: true, visualHull: true, observations },
  });
}

function local(surfaces) {
  return { format: 'brickbuild-observations', version: '2.0', scope: 'local-surfaces', surfaces };
}

function roundChoice(region) {
  const choiceSet = buildChoiceSet({
    catalog, dims, photos: [{ id: 'v0-90', azimuth: 0, elevation: 90, roll: 0, sha256: 'a'.repeat(64) }],
    regions: [{ region, views: [{ photoId: 'v0-90', rectNorm: [0.1, 0.1, 0.8, 0.6] }], suggestedKinds: ['round'] }],
  });
  const { observations } = compileChoiceAnswers({
    choiceSet, setId: choiceSet.setId, answers: [{ taskId: choiceSet.tasks[0].taskId, optionId: 'A' }],
  });
  return observations;
}

test('有效范围内零命中不能改变稀疏模型的连接器、颜色、件号、姿态或雕刻选择', async () => {
  const size = { xStuds: 7, zStuds: 7, yPlates: 7 };
  const hints = local(['tile', 'round', 'cslope', 'plate'].map((kind, y) => ({ kind, region: { x: 1, y, z: 3 } })));
  const base = await diagnose(size, null, true);
  const result = await diagnose(size, hints, true);
  assert.ok(base.fitStats.partAccurate.familyHistogram.snot > 0);
  assert.ok(new Set(base.parts.map((p) => p.color)).size > 1);
  assert.deepEqual(result.parts, base.parts);
  assert.deepEqual(result.carveAttempts, base.carveAttempts);
  assert.equal(result.selectedAttempt, base.selectedAttempt);
  const { observationPriors: stats, ...actual } = result.fitStats.partAccurate;
  const { observationPriors: plain, ...expected } = base.fitStats.partAccurate;
  assert.deepEqual(actual, expected);
  assert.equal(plain.enabled, false);
  assert.equal(stats.enabled, true);
  assert.equal(stats.applied, false);
  assert.equal(stats.scope, 'local-surfaces');
  assert.deepEqual(stats.attemptedSurfaceHintHits, {});
  assert.deepEqual(stats.preferredFamilies, []);
  assert.ok(stats.warnings.some((w) => w.code === 'obs-local-no-hit'));

  // 无 scope 的旧式 v2 仍提供整模型家族偏好。
  const { scope, ...legacy } = hints;
  const legacyFit = await diagnose(size, legacy, true);
  assert.ok(legacyFit.fitStats.partAccurate.observationPriors.preferredFamilies.some((f) => f.family === 'tile'));
  assert.equal(legacyFit.fitStats.partAccurate.surfaceColor, undefined);
});

test('局部 round 确实改变命中区域的选件，未影响下层支撑或远端零件', async () => {
  const observations = roundChoice({ x: [0, 1], y: 5, z: [0, 2] });
  const base = await diagnose(dims, null);
  const result = await diagnose(dims, observations);
  const { observationPriors: stats, audit } = result.fitStats.partAccurate;
  assert.equal(stats.applied, true);
  assert.deepEqual(stats.surfaceHintHits, { round: 6 });
  assert.deepEqual(stats.attemptedSurfaceHintHits, stats.surfaceHintHits);
  assert.deepEqual(stats.preferredFamilies, []);
  assert.equal(stats.inventoryHints, 0);
  assert.equal(audit.errors + audit.structural, 0);
  assert.equal(audit.connectedComponents, 1);
  assert.equal(result.selectedAttempt, base.selectedAttempt);
  assert.equal(result.carveAttempts.length, base.carveAttempts.length);
  const round = (p) => catalog.parts[p.part].kind === 'round';
  assert.ok(!base.parts.some(round) && result.parts.some(round));
  const outside = (parts) => parts.filter((p) => p.at[1] < 3 || p.at[2] === 3).map(({ id, step, ...rest }) => rest);
  assert.deepEqual(outside(result.parts), outside(base.parts));
});

test('相同形状的更窄提示会引发跨界拆件，最终只能保留未提示模型并报告实际尝试', async () => {
  const observations = roundChoice({ x: 0, y: 5, z: 0 });
  const base = await diagnose(dims, null);
  const unchanged = await diagnose(dims, local([{ kind: 'plate', region: { x: 0, y: 5, z: 0 } }]));
  assert.deepEqual(unchanged.parts, base.parts);
  const noChange = unchanged.fitStats.partAccurate.observationPriors;
  assert.equal(noChange.applied, false);
  assert.deepEqual(noChange.attemptedSurfaceHintHits, { plate: 1 });
  assert.ok(noChange.warnings.some((w) => w.code === 'obs-local-unchanged'));
  const proposal = fitHullToParts(base.grid, { catalog, partAccurate: true, observations });
  assert.ok(proposal.parts.some((p) => p.at[2] >= 2 && !base.parts.some((q) => q.at.join() === p.at.join())));
  const result = await diagnose(dims, observations);
  assert.deepEqual(result.parts, base.parts);
  assert.deepEqual(result.carveAttempts, base.carveAttempts);
  const stats = result.fitStats.partAccurate.observationPriors;
  assert.equal(stats.scope, 'local-surfaces');
  assert.equal(stats.applied, false);
  assert.deepEqual(stats.attemptedSurfaceHintHits, { round: 1 });
  assert.deepEqual(stats.surfaceHintHits, {});
  assert.ok(stats.warnings.some((w) => w.code === 'obs-local-outside-region'));
});

test('取色去斑重跑保留局部选件与实际网格裁切告警，混合意图或无界清单明确拒绝', () => {
  const grid = new VoxelGrid(dims);
  grid.data.fill(1);
  grid.colors.fill(4);
  grid.setColor(1, 2, 2, 14);
  const round = { kind: 'round', region: { x: [0, 1], y: 5, z: [0, 1] } };
  const observations = local([round, { kind: 'tile', region: { x: 2, y: 5, z: 1 } }]);
  const opts = { catalog, partAccurate: true, shellThickness: 0 };
  const fit = fitHullToParts(grid, { ...opts, observations });
  const { surfaceColor, observationPriors: stats } = fit.stats.partAccurate;
  assert.equal(surfaceColor.denoiseVoxels, 1);
  assert.deepEqual(stats.surfaceHintHits, { round: 4 });
  assert.ok(stats.warnings.some((w) => w.code === 'obs-region-out-of-bounds'));
  assert.ok(fit.parts.some((p) => catalog.parts[p.part].kind === 'round'));
  for (const extra of [
    { version: '1.0' }, { surfaces: [] }, { surfaces: [{ kind: 'round' }] }, { surfaces: [{ ...round, region: { x: 0 } }] },
    { surfaces: [{ ...round, kind: 'unknown' }] }, { surfaces: [{ ...round, partHints: ['3941'] }] },
    { inventory: [{ part: '3001' }] }, { assemblies: [{ up: '+y' }] }, { cavities: [{ kind: 'hollow', region: { x: 50 } }] },
  ]) assert.throws(() => fitPartsAccurate(grid, { ...opts, observations: { ...observations, ...extra } }), /local-surfaces/);
  assert.throws(() => fitHullToParts(grid, { ...opts, observations, observationPriors: {} }), /local-surfaces/);
});
