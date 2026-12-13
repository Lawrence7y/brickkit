// Phase 18-A：照片为合成控制，只核对重放语义，不衡量实拍准确率。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validate } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { searchStructure, structureCandidates } from '../src/core/convert/choices/structure-search.js';
import { scoreStructureEvidence } from '../src/core/convert/choices/structure-evidence.js';
import { replayCandidates } from '../tools/candidate-replay.mjs';
import {
  CATALOG as catalog, DIMS, cellsOf, photoSetOf, seamSegments, splitCandidate, writePhotoDir, writeSilhouetteDir,
} from './helpers/structure-fixture.mjs';

const audit = (model) => validate(model, catalog, { seamAudit: true, motionAudit: true });

async function fit(photoDir) {
  const { diag } = await diagnosePhotoOnly({
    catalog, photoSet: photoSetOf(), photoDir, baseWidth: 8, dims: DIMS,
    diagnose: { bands: 5, noRender: true, partAccurate: true, dims: DIMS, dimsBase: 'auto' },
  });
  const { enabled, model, grid } = diag.visualHull;
  assert.equal(enabled, true);
  return { catalog, model, grid };
}

function checkReplay(input) {
  const production = searchStructure(input);
  const pool = structureCandidates(input).candidates;
  const result = replayCandidates(input);
  const { baseline, selected, search, candidates } = result;
  assert.equal(baseline, input.model);
  assert.deepEqual({ model: selected, search }, production);
  assert.equal(candidates.length, pool.length);
  assert.equal(candidates.length, search.attempted);
  assert.equal(new Set(candidates.map((c) => c.id)).size, candidates.length);
  for (const [i, row] of candidates.entries()) {
    const { removed, cover, kind } = pool[i];
    assert.ok(typeof row.id === 'string' && row.id.length);
    assert.equal(row.kind, kind);
    assert.deepEqual(row.removedIds, removed.map((p) => p.id));
    const added = cover.map((p, j) => ({ ...p, id: row.addedIds[j] }));
    assert.equal(row.addedIds.length, added.length);
    assert.ok(row.addedIds.every((id) => typeof id === 'string' && !baseline.parts.some((p) => p.id === id)));
    const parts = baseline.parts.filter((p) => !removed.includes(p));
    parts.splice(baseline.parts.findIndex((p) => removed.includes(p)), 0, ...added);
    assert.equal(new Set(parts.map((p) => p.id)).size, parts.length);
    assert.deepEqual(row.model, { ...baseline, parts }, '未通过者也须保留完整模型和插入顺序');
    const { supported, reason, score } = scoreStructureEvidence({ ...input, removed, added });
    assert.deepEqual(row.evidence, { supported, reason, score });
    const report = audit(row.model);
    // 合成砖墙只带缺省 format，等占据拆合保持外围扣合，故可独立逐件核对审计结果。
    const valid = report.ok && report.stats.connectedComponents === 1 && report.warnings.every((w) => w.code === 'format');
    assert.equal(row.physical.valid, valid);
    assert.equal(row.physical.reasons.length === 0, valid);
    assert.ok(row.physical.reasons.every((r) => typeof r === 'string' && r.length));
  }
  return result;
}

test('同一合成砖墙只改变照片接缝，生产选择一致，全部候选独立双审计且不修改输入', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'brickkit-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeSilhouetteDir(dir);
  const { model, grid } = await fit(dir);
  const seams = seamSegments(model);
  writePhotoDir(dir, { grid, segments: seams });
  const input = await fit(dir);
  // 原始照片缓存不可枚举，需要显式纳入快照。
  const snapshot = () => structuredClone({ ...input, views: input.grid.colorViews });
  const prior = snapshot();
  const control = checkReplay(input);
  assert.deepEqual(replayCandidates(input), control);
  assert.deepEqual(snapshot(), prior);
  assert.equal(control.selected, control.baseline);
  assert.equal(control.search.examined, 0);
  assert.equal(control.search.rejected.evidence, control.candidates.length);
  assert.ok(control.candidates.length > 64, '离线审计不受生产的 64 次物理预算限制');
  assert.ok(control.candidates.every((c) => !c.evidence.supported));
  assert.ok(control.candidates.some((c) => c.physical.valid));
  assert.ok(control.candidates.some((c) => c.physical.reasons.includes('disconnected')));

  const split = splitCandidate(model);
  writePhotoDir(dir, { grid, segments: seams.concat(split.seamSegments) });
  const withSeam = await fit(dir);
  const positive = checkReplay(withSeam);
  assert.equal(positive.search.accepted, 1);
  const [region] = positive.search.regions;
  const chosen = positive.candidates.find((c) => c.evidence.supported && c.physical.valid
    && c.evidence.score === region.score && c.kind === region.kind);
  assert.ok(chosen);
  assert.deepEqual(chosen.model, positive.selected);
  assert.deepEqual(chosen.removedIds, region.removedIds);
  assert.deepEqual(chosen.addedIds, region.addedIds);
  const physical = ({ id, physical }) => [id, physical];
  assert.deepEqual(positive.candidates.map(physical), control.candidates.map(physical));

  // 保持照片不变，只留下目标底砖。此时照片仍支持原拆法，拆出的砖却已无跨缝支撑。
  const alone = checkReplay({ ...withSeam, model: { ...model, parts: [split.part] } });
  assert.equal(alone.search.accepted, 0);
  assert.ok(alone.search.rejected.unsafe > 0);
  assert.ok(alone.candidates.some((c) => c.evidence.supported && c.physical.reasons.includes('disconnected')));
});

function gridInput(parts) {
  const grid = new VoxelGrid({ xStuds: 6, zStuds: 2, yPlates: 9 });
  for (const part of parts) for (const cell of cellsOf(part)) grid.set(...cell, 1);
  return { catalog, grid, model: { format: 'brickbuild', parts } };
}

const brick = (id, part, x, y, step) => ({ id, part, color: 4, at: [x, y, 0], rot: 0, step });

test('保留原有 step-order，拒绝同码同数量但新增违序零件的拆法，跳过已占用的 local id', () => {
  const input = gridInput([brick('local-1', '3001', 0, 0, 2), brick('upper', '3001', 0, 3, 1)]);
  const before = audit(input.model).warnings;
  assert.deepEqual(before.map((w) => w.code), ['step-order']);
  const { candidates } = replayCandidates(input);
  assert.ok(candidates.some((c) => c.physical.valid));
  assert.ok(candidates.some((c) => !c.physical.valid));
  for (const c of candidates) {
    assert.equal(c.addedIds[0], 'local-2');
    const after = audit(c.model);
    assert.ok(after.ok && after.stats.connectedComponents === 1);
    assert.deepEqual(after.warnings.map((w) => w.code), ['step-order']);
    if (c.removedIds.includes('upper')) {
      assert.deepEqual(c.physical, { valid: false, reasons: ['new-warning'] });
      assert.deepEqual(after.warnings[0].parts, c.addedIds);
    } else {
      assert.deepEqual(after.warnings, before);
      assert.deepEqual(c.physical, { valid: true, reasons: [] });
    }
  }
});

test('单连通且基础校验通过的单凸点悬臂仍被拒绝，完整候选可复验', () => {
  const input = gridInput([brick('base', '3010', 0, 0, 1), brick('mid', '3010', 0, 3, 2), brick('tip', '3622', 3, 6, 3)]);
  assert.deepEqual(audit(input.model).warnings, []);
  const { candidates } = replayCandidates(input);
  const rejected = candidates.find((c) => c.physical.reasons.includes('cantilever-single-stud'));
  assert.ok(rejected && !rejected.physical.valid && !rejected.evidence.supported);
  const report = audit(rejected.model);
  assert.equal(report.ok, true);
  assert.equal(report.stats.connectedComponents, 1);
  assert.ok(report.warnings.some((w) => w.code === 'cantilever-single-stud'));
});

test('输入非法和不安全基线显式失败，合法空池如实返回生产结果', () => {
  assert.throws(() => replayCandidates({}), /input-invalid/);
  const a = brick('a', '3005', 0, 0, 1);
  assert.throws(() => replayCandidates(gridInput([a, brick('b', '3005', 3, 0, 1)])), /baseline-unsafe/);
  const input = gridInput([a]);
  const truncated = gridInput([a]);
  truncated.grid.data = new Uint8Array(0);
  assert.throws(() => replayCandidates(truncated), /input-invalid/);
  const { model: selected, search } = searchStructure(input);
  assert.equal(search.rejected['no-candidate'], 1);
  assert.deepEqual(replayCandidates(input), { baseline: input.model, selected, search, candidates: [] });
});
