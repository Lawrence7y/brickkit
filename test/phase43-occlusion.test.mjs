/**
 * Phase 43 B — occlusion / slope attribution and reshoot clues.
 *
 * All fixtures use the production createBuilder + merged catalog, production
 * projectVisibleOwners projection and loadFreshCorrectionContext registration;
 * no CLI is spawned, no real photo / lock / holdout / ledger file is touched,
 * and selectReviewTargets is called directly with the documented flag.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { fileURLToPath } from 'node:url';
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { projectVisibleOwners, createBaselineProjectionFrame } from '../src/core/repair/visibility.js';
import { loadFreshCorrectionContext } from '../src/core/repair/suggest-corrections.js';
import {
  createFineGeometryProvider,
} from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView, warpFineRaster } from '../src/core/photos/fine-part-raster.js';
import { REGISTER_PAD, buildWarpTransformStep } from '../src/core/photos/register-views.js';
import {
  verifySelectionGeometry,
  VERIFY_SELECTION_GEOMETRY_THRESHOLDS,
} from '../src/core/photos/verify-selection-geometry.js';
import { selectReviewTargets, analyzeView, collectPhotoExtraEvidence, SELECT_REVIEW_TARGETS_THRESHOLDS } from '../src/core/photos/select-review-targets.js';
import { prepareContexts, resolveCatalogPartsMap, createIssueSink, CORRECTION_EVIDENCE_THRESHOLDS } from '../src/core/repair/correction-evidence.js';
import {
  resolveOcclusionAttribution,
  OCCLUSION_ATTRIBUTION_THRESHOLDS,
} from '../src/core/photos/occlusion-attribution.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIZE = 224;
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const VIEWS = Object.freeze([
  { id: 'front', az: 0, el: 0 },
  { id: 'right', az: 90, el: 0 },
  { id: 'back', az: 180, el: 0 },
  { id: 'left', az: 270, el: 0 },
  { id: 'front-up', az: 0, el: 35 },
  { id: 'right-up', az: 90, el: 35 },
  { id: 'back-up', az: 180, el: 35 },
  { id: 'left-up', az: 270, el: 35 },
]);

const NEW_ANGLES = Object.freeze([
  { id: 'az30-up20', az: 30, el: 20 },
  { id: 'az120-up20', az: 120, el: 20 },
  { id: 'az240-up20', az: 240, el: 20 },
  { id: 'az300-up20', az: 300, el: 20 },
  { id: 'az45', az: 45, el: 0 },
  { id: 'az135', az: 135, el: 0 },
  { id: 'az225', az: 225, el: 0 },
  { id: 'az315', az: 315, el: 0 },
]);

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase43-'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function writeView(photosDir, masksDir, truth, view, requiredId) {
  const raster = projectVisibleOwners(truth, catalog, {
    az: view.az, el: view.el, w: SIZE, h: SIZE, pad: 0.08,
  });
  if (requiredId && !raster.ids.includes(requiredId)) {
    throw new Error(`${view.id}: truth projection missing ${requiredId}`);
  }
  const raw = Buffer.alloc(SIZE * SIZE * 4);
  const rawMask = Buffer.alloc(SIZE * SIZE * 4);
  for (let i = 0; i < raster.mask.length; i += 1) {
    const on = raster.mask[i] === 1;
    raw[i * 4] = on ? 200 : 245;
    raw[i * 4 + 1] = on ? 50 : 245;
    raw[i * 4 + 2] = on ? 50 : 245;
    raw[i * 4 + 3] = 255;
    const m = on ? 255 : 0;
    rawMask[i * 4] = m;
    rawMask[i * 4 + 1] = m;
    rawMask[i * 4 + 2] = m;
    rawMask[i * 4 + 3] = 255;
  }
  const photo = await sharp(raw, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  const mask = await sharp(rawMask, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  const name = `${view.id}.png`;
  fs.writeFileSync(path.join(photosDir, name), photo);
  fs.writeFileSync(path.join(masksDir, name), mask);
  return {
    id: view.id,
    file: name,
    kind: 'exterior',
    azimuth: view.az,
    elevation: view.el,
    width: SIZE,
    height: SIZE,
    sha256: sha256Hex(photo),
    foregroundMask: {
      file: path.join(masksDir, name),
      photoSha256: sha256Hex(photo),
      sha256: sha256Hex(mask),
      method: 'analytic projection from truth model (phase43 test)',
      reviewed: true,
    },
  };
}

function buildRecovery(bp, { locked = false, frozen = false } = {}) {
  const b = createBuilder({ catalog, meta: { name: 'phase43-recovery', front: '+z' } });
  b.add('3001', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'landmark', on: 'base', stud: 0, step: 2 });
  b.add(bp, 4, { id: 'target', on: 'base', stud: 6, step: 2 });
  const model = b.model();
  if (locked || frozen) {
    const target = model.parts.find((p) => p.id === 'target');
    if (locked) target.locked = true;
    if (frozen) target.frozen = true;
  }
  return model;
}

function buildSlope(bp, { lockedPostB = false } = {}) {
  const b = createBuilder({ catalog, meta: { name: 'phase43-slopeB', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 });
  b.add('3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 });
  b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
  b.add(bp, 4, { id: 'postB', on: 'deck', stud: 24, step: 2 });
  const model = b.model();
  if (lockedPostB) model.parts.find((p) => p.id === 'postB').locked = true;
  return model;
}

async function prepareSelection(tmp, { truth, baseline, views = VIEWS }) {
  assert.equal(validate(truth, catalog, STRICT_OPTS).ok, true, 'truth must be legal');
  assert.equal(validate(baseline, catalog, STRICT_OPTS).ok, true, 'baseline must be legal');
  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(tmp, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];
  for (const view of views) manifest.push(await writeView(photosDir, masksDir, truth, view, null));
  const photoSet = { format: 'brickbuild-photos', version: '0.2', photos: manifest };
  const modelSha256 = sha256Hex(Buffer.from(JSON.stringify(baseline)));
  const sink = {
    errors: [], warnings: [], seen: new Set(),
    stats: { stages: {}, skipped: {}, repeatedIssues: 0 }, views: [],
  };
  const fresh = await loadFreshCorrectionContext(baseline, photoSet, catalog, {
    dir: photosDir, maskDir: masksDir, modelSha256,
  }, sink);
  assert.ok(fresh, `fresh context failed: ${JSON.stringify(sink.errors)}`);
  return { fresh, modelSha256 };
}

function assertAmbiguityShape(ambiguities, model) {
  assert.ok(Array.isArray(ambiguities));
  const ids = new Set(model.parts.map((p) => p.id));
  for (const a of ambiguities) {
    assert.ok(isRecord(a), 'ambiguity must be an object');
    assert.deepEqual(Object.keys(a).sort(), ['directions', 'partIds', 'pixels', 'reasons', 'views']);
    assert.ok(Array.isArray(a.partIds) && a.partIds.length > 0);
    for (const id of a.partIds) {
      assert.equal(typeof id, 'string');
      assert.ok(ids.has(id), `unknown instance in clue: ${id}`);
    }
    assert.ok(Number.isInteger(a.views) && a.views >= 1);
    assert.ok(Array.isArray(a.directions) && a.directions.length > 0);
    for (const d of a.directions) {
      assert.deepEqual(Object.keys(d).sort(), ['azimuth', 'elevation']);
      assert.ok(Number.isFinite(d.azimuth) && Number.isFinite(d.elevation));
      assert.ok(d.azimuth >= 0 && d.azimuth < 360);
      assert.ok(d.elevation >= -90 && d.elevation <= 90);
    }
    assert.ok(Number.isInteger(a.pixels) && a.pixels >= 0);
    assert.ok(Array.isArray(a.reasons) && a.reasons.length > 0);
    for (const r of a.reasons) assert.equal(typeof r, 'string');
  }
}

/* ───────────────────────── Contract / default behaviour ───────────────────────── */

test('默认行为完全保留：未传 disambiguate 时无 ambiguities 字段，选择结果与 Phase42 一致', async () => {
  const tmp = mkTmp();
  try {
    const baseline = buildRecovery('3023');
    const truth = buildRecovery('3004');
    const { fresh, modelSha256 } = await prepareSelection(tmp, { truth, baseline });
    const plain = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256,
    });
    assert.equal(plain.ok, true, JSON.stringify(plain.errors));
    assert.equal('ambiguities' in plain, false);
    assert.deepEqual(plain.selectedPartIds, ['target']);
    assert.ok(plain.suspects.some((s) => s.partId === 'target' && s.views >= 2));

    // Non-boolean disambiguate fails closed, without leaking a clue array.
    const bad = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256, disambiguate: 'yes',
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => e.code === 'disambiguate-invalid'));
    assert.equal(bad.ambiguities, undefined, '非布尔开关失败关闭，不输出线索数组');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('disambiguate 合同：紧凑确定性、只含实例号/已登记方向/原因，不含帧、路径或像素数据', async () => {
  const tmp = mkTmp();
  try {
    const baseline = buildSlope('3004');
    const truth = buildSlope('3298');
    const { fresh, modelSha256 } = await prepareSelection(tmp, { truth, baseline });
    const sel = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256, disambiguate: true,
    });
    assert.equal(sel.ok, true, JSON.stringify(sel.errors));
    assert.ok(Array.isArray(sel.ambiguities));
    assertAmbiguityShape(sel.ambiguities, baseline);
    const json = JSON.stringify(sel);
    assert.ok(!/"frames"\s*:\s*\[/.test(json) && !/"contexts"\s*:\s*\[/.test(json),
      'selection 不得包含原始帧数组');
    assert.ok(!json.includes('"buffer"') && !json.includes('"owners"'));
    assert.ok(!json.includes(tmp), 'clue must not leak temp paths');
    assert.ok(Number.isInteger(sel.stats.ambiguities));
    assert.ok(Number.isInteger(sel.stats.occlusion.regions));

    const second = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256, disambiguate: true,
    });
    assert.deepEqual(second, sel, 'disambiguate report must be deterministic');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ───────────────────────── slopeB old sample ───────────────────────── */

test('slopeB 旧八张：原模式 no-suspects，新模式给出可解释补拍线索且不可唯一选中', async () => {
  const tmp = mkTmp();
  try {
    const baseline = buildSlope('3004');
    const truth = buildSlope('3298');
    const { fresh, modelSha256 } = await prepareSelection(tmp, { truth, baseline });
    const plain = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256,
    });
    assert.deepEqual(plain.selectedPartIds, []);
    assert.deepEqual(plain.suspects, []);
    assert.deepEqual(plain.reasons, ['no-suspects']);
    assert.equal(plain.stats.independenceGroups, 6, '8 declared views collapse to 6 independent groups');
    assert.equal(plain.stats.ambiguousPixels, 1522);

    const dis = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256, disambiguate: true,
    });
    assert.deepEqual(dis.selectedPartIds, [], '单方向差异不得唯一选中');
    assert.deepEqual(dis.suspects, []);
    assert.deepEqual(dis.reasons, ['no-suspects']);
    assert.equal(dis.ambiguities.length, 1);
    const clue = dis.ambiguities[0];
    assertAmbiguityShape([clue], baseline);
    assert.deepEqual(clue.partIds, ['postB'], '仅列实际可归属且非锁的实例（deck 被 review 依赖锁排除）');
    assert.equal(clue.views, 1, '只有一个独立方向出现差异');
    assert.deepEqual(clue.directions, [{ azimuth: 270, elevation: 35 }]);
    assert.equal(clue.pixels, 1522);
    assert.ok(clue.reasons.includes('multi-adjacent-boundary'), '必须写明多邻接歧义');
    assert.ok(clue.reasons.includes('insufficient-independent-directions'), '必须写明独立方向不足');
    assert.ok(clue.reasons.includes('protected-candidate-excluded'), '必须写明排除锁候选，不能把多邻接当成唯一');
    assert.equal(dis.stats.occlusion.allProtectedRegions, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ───────────────────────── New angles / different layouts ───────────────────────── */

test('真实新角度改变证据：Recovery 模型加新方向后独立方向数增加，disambiguate 不降原判据', async () => {
  const tmp = mkTmp();
  try {
    const baseline = buildRecovery('3023');
    const truth = buildRecovery('3004');
    const { fresh, modelSha256 } = await prepareSelection(tmp, {
      truth, baseline, views: [...VIEWS, ...NEW_ANGLES],
    });
    const plain = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256,
    });
    const dis = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256, disambiguate: true,
    });
    assert.equal(plain.ok, true, JSON.stringify(plain.errors));
    assert.equal(dis.ok, true, JSON.stringify(dis.errors));
    // Original criteria unchanged: same suspects / selected as the non-disambiguated call.
    assert.deepEqual(dis.selectedPartIds, plain.selectedPartIds);
    assert.deepEqual(dis.suspects.map((s) => s.partId), plain.suspects.map((s) => s.partId));
    assert.deepEqual(dis.reasons, plain.reasons);
    // New angles do raise independent view support for the true wrong part.
    const target = dis.suspects.find((s) => s.partId === 'target');
    assert.ok(target, '新角度下必须能定位误装实例');
    assert.ok(target.views >= 2);
    assert.ok(dis.stats.independenceGroups >= 8, '新增方向必须形成更多独立组');
    assert.ok(target.reasons.includes('photo-foreground-extra') || target.reasons.includes('model-foreground-extra'));
    // Disambiguation adds bounded clues without turning adjacency into selection.
    assertAmbiguityShape(dis.ambiguities, baseline);
    for (const clue of dis.ambiguities) {
      assert.ok(!clue.reasons.includes('identity-confirmed'));
    }
    assert.ok(dis.stats.occlusion.convergedParts >= 0);
    assert.ok(dis.ambiguities.length <= OCCLUSION_ATTRIBUTION_THRESHOLDS.maxAmbiguities);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('不同布局与新角度也不能硬推身份：slopeB 即使证据仍不足也只给线索', async () => {
  const tmp = mkTmp();
  try {
    const baseline = buildSlope('3004');
    const truth = buildSlope('3298');
    const { fresh, modelSha256 } = await prepareSelection(tmp, {
      truth, baseline, views: [...VIEWS, ...NEW_ANGLES],
    });
    const dis = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256, disambiguate: true,
    });
    assert.equal(dis.ok, true, JSON.stringify(dis.errors));
    // More angles expose more ambiguous regions, but no candidate-set singleton
    // with unique-boundary support exists, so the algorithm abstains from selection.
    assert.deepEqual(dis.selectedPartIds, []);
    assert.ok(!dis.suspects.some((s) => s.partId === 'postB'), '不得把多邻接区硬推成 postB');
    assert.ok(dis.ambiguities.length > 0, '必须保留补拍线索');
    assertAmbiguityShape(dis.ambiguities, baseline);
    const clue = dis.ambiguities.find((a) => a.partIds.includes('postB'));
    assert.ok(clue, '线索中应包含 postB 作为候选之一');
    assert.ok(clue.reasons.some((r) => /multi-adjacent|protected/.test(r)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ───────────────────────── Protection / lock behaviour ───────────────────────── */

test('反方向 surplus 不算佐证：model-foreground-extra 场景不得产生 unique-boundary-support 提升', async () => {
  const tmp = mkTmp();
  try {
    // truth has the smaller plate (3023), baseline the taller brick (3004):
    // the distinctive error is model-foreground-extra (model surplus), the opposite
    // direction from the unique-boundary support required by disambiguation.
    const baseline = buildRecovery('3004');
    const truth = buildRecovery('3023');
    const { fresh, modelSha256 } = await prepareSelection(tmp, { truth, baseline });
    const dis = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256, disambiguate: true,
    });
    assert.equal(dis.ok, true, JSON.stringify(dis.errors));
    const boosted = dis.suspects.filter((s) => s.reasons.includes('unique-boundary-support'));
    assert.deepEqual(boosted, [], 'model-foreground-extra surplus 不得被记为 unique-boundary-support');
    assert.ok(dis.stats.occlusion.convergedParts === 0 || dis.stats.occlusion.suspects === 0);
    // Original Phase42 selection (via surplus) remains intact and untouched.
    const plain = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256,
    });
    assert.deepEqual(dis.suspects, plain.suspects);
    assert.deepEqual(dis.selectedPartIds, plain.selectedPartIds);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('全保护：可疑实例被锁时不发可行动建议，锁定候选仍算可能遮挡者', async () => {
  const tmp = mkTmp();
  try {
    const baseline = buildSlope('3004', { lockedPostB: true });
    const truth = buildSlope('3298');
    const { fresh, modelSha256 } = await prepareSelection(tmp, { truth, baseline });
    const dis = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256, disambiguate: true,
    });
    assert.equal(dis.ok, true, JSON.stringify(dis.errors));
    assert.deepEqual(dis.selectedPartIds, []);
    assert.equal(dis.ambiguities.length, 0, '所有候选受保护时不发可行动补拍建议');
    assert.equal(dis.stats.occlusion.allProtectedRegions >= 1, true);
    assert.deepEqual(dis.reasons.includes('all-suspects-locked') || dis.reasons.includes('no-suspects'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ───────────────────────── Convergence unit tests ───────────────────────── */

function syntheticInput({
  candidateSets,
  uniquePixels = 100,
  corroborationGroups,
  protectedIds = [],
  flags = {},
}) {
  const views = [];
  const analyses = [];
  for (const [g, sets] of candidateSets) {
    for (const candidates of sets) {
      views.push({ independenceGroup: g, pose: { az: g * 45, el: 10 } });
      analyses.push({
        ambiguousRegions: [{
          candidates,
          pixels: 100,
          tie: flags.tie === true,
          weak: flags.weak === true,
        }],
      });
    }
  }
  const groups = new Map();
  const pix = new Map();
  if (Array.isArray(corroborationGroups)) {
    groups.set('suspect', new Set(corroborationGroups));
    pix.set('suspect', uniquePixels);
  }
  return {
    views, analyses,
    uniqueGroups: groups, uniquePixels: pix,
    protected: new Set(protectedIds),
  };
}

/* ───────────────────────── Isolated negative reproduction ───────────────────────── */

test('隔离负例（任务复现）：tie=true / weak=true 只有部分已知邻居，不得作为正向收敛证据', () => {
  for (const flag of ['tie', 'weak']) {
    const input = {
      views: [0, 90].map((az, i) => ({ independenceGroup: i, pose: { az, el: 0 } })),
      analyses: ['left', 'right'].map((x) => ({
        ambiguousRegions: [{ candidates: ['shared', x], pixels: 100, [flag]: true }],
      })),
      uniqueGroups: new Map([['shared', new Set([7])]]),
      uniquePixels: new Map([['shared', 100]]),
    };
    const out = resolveOcclusionAttribution(input);
    assert.deepEqual(out.suspects, [], `${flag}: 污染区域不得收敛出 shared`);
    assert.equal(out.stats.convergedParts, 0);
    assert.equal(out.stats.pollutedRegions, 2);
    assert.equal(out.ambiguities.length, 2, `${flag}: 仍应保留两条补拍线索`);
    const reasons = out.ambiguities.flatMap((a) => a.reasons);
    assert.ok(reasons.includes(flag === 'tie' ? 'tied-owner-neighbour' : 'weak-visible-neighbour'));
  }

  const single = syntheticInput({
    candidateSets: [[1, [['suspect']]], [2, [['suspect']]]],
    corroborationGroups: [9],
    flags: { tie: true },
  });
  const out = resolveOcclusionAttribution(single);
  assert.deepEqual(out.suspects, [], '单一可见候选 + 未知不得当作唯一');
  assert.ok(out.ambiguities.every((a) => a.reasons.includes('single-visible-adjacent-candidate')));
});

test('佐证必须独立于收敛方向：同组佐证不得提升', () => {
  const sameGroup = syntheticInput({
    candidateSets: [[1, [['suspect', 'a']]], [2, [['suspect', 'b']]]],
    corroborationGroups: [1],
  });
  const out = resolveOcclusionAttribution(sameGroup);
  assert.equal(out.suspects.length, 0, '同组佐证不算独立佐证');
  assert.equal(out.stats.convergedWithoutCorroboration, 1);
  assert.ok(out.ambiguities.some((a) => a.reasons.includes('converged-without-independent-corroboration')));
});

test('收敛成功路径：干净交集唯一 + 独立的 photo-foreground 唯一边界佐证', () => {
  const input = syntheticInput({
    candidateSets: [[1, [['suspect', 'a']]], [2, [['suspect', 'b']]], [3, [['suspect', 'c']]]],
    corroborationGroups: [4],
    uniquePixels: 42,
  });
  const out = resolveOcclusionAttribution(input);
  assert.equal(out.suspects.length, 1);
  assert.equal(out.suspects[0].partId, 'suspect');
  assert.equal(out.suspects[0].score, 42, '分数只用唯一边界像素，不重复记歧义像素');
  assert.equal(out.suspects[0].views, 3);
  assert.ok(out.suspects[0].reasons.includes('multi-view-candidate-convergence'));
  assert.ok(out.suspects[0].reasons.includes('unique-boundary-support'));
  assert.equal(out.stats.convergedParts, 1);
});

test('收敛弃权：共享底座假交集、无独立佐证、全保护均不得提升为目标', () => {
  const shared = resolveOcclusionAttribution(syntheticInput({
    candidateSets: [[1, [['suspect', 'base']]], [2, [['suspect', 'base']]]],
    protectedIds: ['base'],
    corroborationGroups: [9],
  }));
  assert.equal(shared.suspects.length, 0, '共享底座假交集不得收敛');
  assert.ok(shared.ambiguities.some((a) => a.reasons.includes('protected-candidate-excluded')));

  const noUnique = resolveOcclusionAttribution(syntheticInput({
    candidateSets: [[1, [['suspect', 'a']]], [2, [['suspect', 'b']]]],
  }));
  assert.equal(noUnique.suspects.length, 0);
  assert.equal(noUnique.stats.convergedWithoutCorroboration, 1);

  const oneGroup = resolveOcclusionAttribution(syntheticInput({
    candidateSets: [[1, [['suspect', 'a']], ['suspect', 'b']]],
    corroborationGroups: [9],
  }));
  assert.equal(oneGroup.suspects.length, 0, '同一方向组内取并集，不得靠重复视角收敛');
  assert.ok(oneGroup.ambiguities.every((a) => a.reasons.includes('insufficient-independent-directions')));

  const allLocked = resolveOcclusionAttribution(syntheticInput({
    candidateSets: [[1, [['suspect', 'a']]], [2, [['suspect', 'b']]]],
    protectedIds: ['suspect', 'a', 'b'],
    corroborationGroups: [9],
  }));
  assert.equal(allLocked.suspects.length, 0);
  assert.equal(allLocked.ambiguities.length, 0, '全保护不得发可行动建议');
  assert.ok(allLocked.stats.allProtectedRegions >= 1);
});

test('硬门槛不可放宽、截断诚实计数：非锁超额不得误称锁，ambiguitiesTotal 为截断前可行动数', () => {
  // Only one independent group, but th tries to relax minConvergenceViews to 1.
  const relaxed = resolveOcclusionAttribution({
    views: [{ independenceGroup: 1, pose: { az: 0, el: 0 } }],
    analyses: [{ ambiguousRegions: [{ candidates: ['p', 'a'], pixels: 100 }] }],
    uniqueGroups: new Map([['p', new Set([7])]]),
    uniquePixels: new Map([['p', 10]]),
    th: { minConvergenceViews: 1, minRegionPixels: 1, maxAmbiguities: 100, maxPartIds: 100 },
  });
  assert.equal(relaxed.stats.convergedParts, 0, 'th 不得把 minConvergenceViews 放宽到 1');
  assert.equal(relaxed.ambiguities.length, 1);

  const manyCandidates = Array.from({ length: 20 }, (_, i) => `p${i}`);
  const truncated = resolveOcclusionAttribution({
    views: [{ independenceGroup: 1, pose: { az: 0, el: 0 } }],
    analyses: [{ ambiguousRegions: [{ candidates: manyCandidates, pixels: 100 }] }],
  });
  assert.equal(truncated.ambiguities[0].partIds.length, 12);
  assert.ok(truncated.ambiguities[0].reasons.includes('part-ids-truncated'));
  assert.ok(!truncated.ambiguities[0].reasons.includes('protected-candidate-excluded'),
    '超额实例不得误称为被锁排除');
  assert.ok(truncated.stats.partIdsTruncated >= 8);
  assert.ok(truncated.warnings.some((w) => w.code === 'ambiguity-part-ids-truncated'));
  assert.equal(truncated.stats.actionableRegions, 1);
});

test('独立方向去重与紧凑截断：SHA/同向折叠在 prepareContexts 完成，线索上限可追溯', async () => {
  const tmp = mkTmp();
  try {
    const baseline = buildSlope('3004');
    const truth = buildSlope('3298');
    const views = [...VIEWS];
    // Claim 32 nearly identical directions (≤20°): they must collapse into one group.
    for (let i = 0; i < 32; i += 1) views.push({ id: `dup${i}`, az: (i % 3), el: 35 });
    const { fresh, modelSha256 } = await prepareSelection(tmp, { truth, baseline, views });
    const dis = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256, disambiguate: true,
    });
    assert.equal(dis.ok, true, JSON.stringify(dis.errors));
    assert.ok(dis.stats.independenceGroups < views.length, '≤20° 方向必须合并计票');
    assert.deepEqual(dis.selectedPartIds, []);
    assert.ok(dis.ambiguities.length <= OCCLUSION_ATTRIBUTION_THRESHOLDS.maxAmbiguities);
    const json = JSON.stringify(dis.ambiguities);
    assert.ok(!json.includes('frame') && !json.includes('mask') && !json.includes('.png'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ───────────────────────── Independent-evidence isolation (43B review fix) ───────────────────────── */

test('同帧混合正反误差：photo-extra 不得借用 model-surplus 过门槛', () => {
  const w = 12;
  const h = 12;
  const n = w * h;
  const photoMask = new Uint8Array(n);
  const baseMask = new Uint8Array(n);
  const baseOwners = new Int32Array(n).fill(-1);
  const baseIds = ['p'];
  const put = (x, y, base, photo) => {
    const p = y * w + x;
    baseMask[p] = base;
    photoMask[p] = photo;
    if (base) baseOwners[p] = 0;
  };
  // 5x5 unique-visible region owned by p (25 visible pixels, no error).
  for (let y = 2; y <= 6; y += 1) for (let x = 2; x <= 6; x += 1) put(x, y, 1, 1);
  // 10 surplus pixels (model foreground, photo background) — opposite direction.
  for (let y = 2; y <= 6; y += 1) for (let x = 7; x <= 8; x += 1) put(x, y, 1, 0);
  // 7 missing pixels (photo foreground, model background) adjacent to p's boundary.
  // Component size 7 >= minComponentPixels(6); pure part pixels 7 < minPartErrorPixels(8).
  for (let x = 2; x <= 8; x += 1) put(x, 7, 0, 1);

  const view = { w, h, photoMask, baseMask, baseOwners, baseIds };
  const analysis = analyzeView(view, SELECT_REVIEW_TARGETS_THRESHOLDS, true);

  // Phase42 mixed evidence is unchanged: 10 surplus + 7 missing = 17 passes the gate.
  const mixed = analysis.evidence.find((r) => r.partId === 'p');
  assert.ok(mixed, 'Phase42 mixed evidence must remain unchanged');
  assert.equal(mixed.pixels, 17);
  assert.deepEqual(mixed.kinds, ['model-foreground-extra', 'photo-foreground-extra']);
  // Phase43B pure evidence: photo-extra alone (7) must NOT clear minPartErrorPixels(8).
  assert.ok(!analysis.photoExtraEvidence.some((r) => r.partId === 'p'),
    '纯 photo-extra 未过面积门槛时不得成为独立佐证');
});

test('同方向重复：同一独立组多帧只取 max，不按帧累加抬分', () => {
  const views = [
    { independenceGroup: 1, pose: { az: 0, el: 0 } },
    { independenceGroup: 1, pose: { az: 5, el: 0 } }, // near-duplicate, same group
    { independenceGroup: 4, pose: { az: 90, el: 0 } },
  ];
  const analyses = [
    { photoExtraEvidence: [{ partId: 'p', pixels: 5, kinds: ['photo-foreground-extra'] }] },
    { photoExtraEvidence: [{ partId: 'p', pixels: 9, kinds: ['photo-foreground-extra'] }] },
    { photoExtraEvidence: [{ partId: 'p', pixels: 12, kinds: ['photo-foreground-extra'] }] },
  ];
  const collected = collectPhotoExtraEvidence(views, analyses);
  assert.deepEqual([...collected.uniqueGroups.get('p')].sort((a, b) => a - b), [1, 4]);
  const byGroup = collected.uniquePixelsByGroup.get('p');
  assert.equal(byGroup.get(1), 9, '同组只取 max=9，不取 5+9=14');
  assert.equal(byGroup.get(4), 12);
  assert.equal(collected.uniquePixels.get('p'), 21, '扁平像素为组内 max 之和 9+12=21，非逐帧求和 26');

  // These deduped values must be what actually drives the promotion score (not a count-only check).
  // syntheticInput hardcodes the corroboration partId as 'suspect', so rename the collected maps.
  const input = syntheticInput({
    candidateSets: [[1, [['p', 'a']]], [2, [['p', 'b']]]],
    corroborationGroups: [1, 4],
    uniquePixels: 21,
  });
  input.uniqueGroups = new Map([['p', new Set([1, 4])]]);
  input.uniquePixelsByGroup = collected.uniquePixelsByGroup;
  const out = resolveOcclusionAttribution(input);
  assert.equal(out.suspects.length, 1);
  assert.equal(out.suspects[0].partId, 'p');
  // Group 1 is a convergence group, so only group 4 (12 px) counts as independent corroboration.
  assert.equal(out.suspects[0].score, 12, '同方向重复不抬分，且收敛组像素被排除');
});

test('同组+新组混合：收敛方向像素不得混入佐证分数，仅同组不得提升', () => {
  const mixed = syntheticInput({
    candidateSets: [[1, [['suspect', 'a']]], [2, [['suspect', 'b']]]],
    corroborationGroups: [1, 4], // group 1 is a convergence group; group 4 is independent
    uniquePixels: 62,
  });
  mixed.uniquePixelsByGroup = new Map([['suspect', new Map([[1, 50], [4, 12]])]]);
  const out = resolveOcclusionAttribution(mixed);
  assert.equal(out.suspects.length, 1);
  assert.equal(out.suspects[0].score, 12, '只取独立组 4 的 12 像素，不混入收敛组 1 的 50 像素');
  assert.ok(out.suspects[0].reasons.includes('unique-boundary-support'));

  const sameOnly = syntheticInput({
    candidateSets: [[1, [['suspect', 'a']]], [2, [['suspect', 'b']]]],
    corroborationGroups: [1],
    uniquePixels: 50,
  });
  sameOnly.uniquePixelsByGroup = new Map([['suspect', new Map([[1, 50]])]]);
  const out2 = resolveOcclusionAttribution(sameOnly);
  assert.equal(out2.suspects.length, 0, '佐证只在收敛组内时不得提升为目标');
  assert.equal(out2.stats.convergedWithoutCorroboration, 1);
  assert.ok(out2.ambiguities.some((a) => a.reasons.includes('converged-without-independent-corroboration')));
});

/* ───────────────────────── 43B final: fine-baseline silhouette verification ───────────────────────── */

const FINE_IDENTITY_TRANSFORM = Object.freeze({ scale: 1, dx: 0, dy: 0, roll: 0 });

function ownerColor(id) {
  const palette = [[198, 62, 58], [58, 126, 194], [54, 153, 102], [221, 154, 48], [142, 98, 190], [48, 164, 172]];
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return palette[h % palette.length];
}

/**
 * Production fine geometry: render the *truth* model's official DAT triangles in
 * the baseline's already-fixed camera frame. No camera search, no answer callback.
 */
async function writeFineView(photosDir, masksDir, baseline, truth, view) {
  const bf = createBaselineProjectionFrame(baseline, catalog, {
    az: view.az, el: view.el, w: SIZE, h: SIZE, pad: REGISTER_PAD,
  });
  const provider = createFineGeometryProvider(catalog);
  const items = [];
  for (const p of truth.parts) {
    if (!isRecord(p) || !catalog.parts[p.part] || catalog.parts[p.part].occupies === false) continue;
    const wg = provider.worldTrianglesFor(p);
    if (!wg.triangles) throw new Error(`truth ${p.part} lacks official DAT triangles`);
    items.push({ id: p.id, triangles: wg.triangles });
  }
  const fine = rasterizeFineView(items, bf, { allowExpand: true });
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(SIZE, SIZE, FINE_IDENTITY_TRANSFORM);
  const mask = new Uint8Array(SIZE * SIZE);
  const owners = new Array(SIZE * SIZE).fill(null);
  for (let y = 0; y < SIZE; y += 1) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    for (let x = 0; x < SIZE; x += 1) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      const lx = sx - fine.offX;
      const ly = sy - fine.offY;
      if (lx >= 0 && lx < fine.rw && ly >= 0 && ly < fine.rh && fine.mask[ly * fine.rw + lx]) {
        const i = y * SIZE + x;
        mask[i] = 1;
        const o = fine.owners[ly * fine.rw + lx];
        owners[i] = o >= 0 && o < fine.ids.length ? fine.ids[o] : null;
      }
      sxF += ux;
      syF += uy;
    }
  }
  const photoRaw = Buffer.alloc(SIZE * SIZE * 4);
  const maskRaw = Buffer.alloc(SIZE * SIZE * 4);
  for (let i = 0; i < mask.length; i += 1) {
    const [r, g, b] = mask[i] === 1 ? ownerColor(owners[i] || '') : [245, 245, 245];
    photoRaw[i * 4] = r; photoRaw[i * 4 + 1] = g; photoRaw[i * 4 + 2] = b; photoRaw[i * 4 + 3] = 255;
    const v = mask[i] === 1 ? 255 : 0;
    maskRaw[i * 4] = v; maskRaw[i * 4 + 1] = v; maskRaw[i * 4 + 2] = v; maskRaw[i * 4 + 3] = 255;
  }
  const photo = await sharp(photoRaw, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  const maskPng = await sharp(maskRaw, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  const name = `${view.id}.png`;
  fs.writeFileSync(path.join(photosDir, name), photo);
  fs.writeFileSync(path.join(masksDir, name), maskPng);
  return {
    id: view.id, file: name, kind: 'exterior', azimuth: view.az, elevation: view.el,
    width: SIZE, height: SIZE, sha256: sha256Hex(photo),
    foregroundMask: {
      file: path.join(masksDir, name), photoSha256: sha256Hex(photo), sha256: sha256Hex(maskPng),
      method: 'official-DAT-triangle-projection (phase43 final test; not real photography)', reviewed: true,
    },
  };
}

function buildFineBoard(bp) {
  const b = createBuilder({ catalog, meta: { name: 'phase43-fine-board', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 });
  b.add('3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 });
  b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
  b.add(bp, 4, { id: 'postB', on: 'deck', stud: 24, step: 2 });
  return b.model();
}

function buildFineRecovery(bp) {
  const b = createBuilder({ catalog, meta: { name: 'phase43-fine-recovery', front: '+z' } });
  b.add('3035', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  b.add('3002', 5, { id: 'railW', on: 'base', stud: 0, step: 2 });
  b.add('3002', 5, { id: 'railS', on: 'base', stud: 2, step: 2 });
  b.add('3004', 4, { id: 'landmark', on: 'base', stud: 12, step: 2 });
  b.add(bp, 4, { id: 'target', on: 'base', stud: 24, step: 2 });
  return b.model();
}

async function prepareFineSelection(tmp, { truth, baseline, views = VIEWS }) {
  assert.equal(validate(truth, catalog, STRICT_OPTS).ok, true, 'truth must be legal');
  assert.equal(validate(baseline, catalog, STRICT_OPTS).ok, true, 'baseline must be legal');
  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(tmp, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];
  for (const view of views) manifest.push(await writeFineView(photosDir, masksDir, baseline, truth, view));
  const photoSet = { format: 'brickbuild-photos', version: '0.2', photos: manifest };
  const modelSha256 = sha256Hex(Buffer.from(JSON.stringify(baseline)));
  const sink = {
    errors: [], warnings: [], seen: new Set(),
    stats: { stages: {}, skipped: {}, repeatedIssues: 0 }, views: [],
  };
  const fresh = await loadFreshCorrectionContext(baseline, photoSet, catalog, {
    dir: photosDir, maskDir: masksDir, modelSha256,
  }, sink);
  assert.ok(fresh, `fresh context failed: ${JSON.stringify(sink.errors)}`);
  return { fresh, modelSha256 };
}

test('43B 最终集成：精细真值正确基线否决盒投影伪影（非空选、无疑点、无补拍线索），旧路径不变', async () => {
  const tmp = mkTmp();
  try {
    const baseline = buildFineBoard('3004');
    const truth = buildFineBoard('3004');
    const { fresh, modelSha256 } = await prepareFineSelection(tmp, { truth, baseline });
    const plain = selectReviewTargets(baseline, catalog, fresh.contexts, { review: fresh.review, modelSha256 });
    const dis = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256, disambiguate: true,
    });
    assert.equal(plain.ok, true, JSON.stringify(plain.errors));
    assert.deepEqual(plain.selectedPartIds, ['railS'], '旧模式仍按盒投影原判据选 railS（不被新模式改写）');
    assert.equal(dis.ok, true, JSON.stringify(dis.errors));
    assert.deepEqual(dis.selectedPartIds, []);
    assert.deepEqual(dis.suspects, []);
    assert.deepEqual(dis.ambiguities, []);
    assert.deepEqual(dis.reasons, ['fine-baseline-explains-all-views']);
    assert.equal(dis.stats.geometryVeto, true);
    assert.equal(dis.stats.fineGeometryVerification.passedViews, 8);
    assert.equal(dis.stats.fineGeometryVerification.groups, 8);
    assert.equal(dis.stats.ambiguitiesTotal, 0);
    assert.ok(dis.warnings.some((w) => w.code === 'fine-geometry-silhouette-explained'));
    assert.ok(dis.blocked.some((b) => b.code === 'fine-geometry-box-artifact'));
    assert.equal(dis.identityAccepted, false);
    assert.equal(dis.applied, 0);
    assert.ok(!JSON.stringify(dis).includes('identity-confirmed'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('43B 最终集成：brickPlateAuto 真实误装仍命中 postB，不为否决降低门槛', async () => {
  const tmp = mkTmp();
  try {
    const baseline = buildFineBoard('3023');
    const truth = buildFineBoard('3004');
    const { fresh, modelSha256 } = await prepareFineSelection(tmp, { truth, baseline });
    const dis = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256, disambiguate: true,
    });
    assert.equal(dis.ok, true, JSON.stringify(dis.errors));
    assert.deepEqual(dis.selectedPartIds, ['postB'], '真实误装必须保留命中');
    assert.ok(dis.suspects.some((s) => s.partId === 'postB' && s.score > 0));
    assert.equal(dis.stats.geometryVeto, false);
    assert.ok(dis.stats.fineGeometryVerification.passedViews < dis.stats.fineGeometryVerification.views);
    assert.ok(dis.warnings.some((w) => w.code === 'fine-geometry-verification-unavailable'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('43B 最终集成：slope 真实误装保留补拍线索，第二布局正确基线同样否决', async () => {
  const tmp = mkTmp();
  try {
    const slopeBaseline = buildFineBoard('3004');
    const slopeTruth = buildFineBoard('3298');
    const slopeDir = path.join(tmp, 'slope');
    fs.mkdirSync(slopeDir, { recursive: true });
    const slopeFresh = await prepareFineSelection(slopeDir, { truth: slopeTruth, baseline: slopeBaseline });
    const slope = selectReviewTargets(slopeBaseline, catalog, slopeFresh.fresh.contexts, {
      review: slopeFresh.fresh.review, modelSha256: slopeFresh.modelSha256, disambiguate: true,
    });
    assert.equal(slope.ok, true, JSON.stringify(slope.errors));
    assert.equal(slope.stats.geometryVeto, false);
    assert.ok(slope.ambiguities.length > 0, '无法解释的真实误差必须保留补拍线索');
    assert.ok(!slope.reasons.includes('fine-baseline-explains-all-views'));

    const recBaseline = buildFineRecovery('3023');
    const recTruth = buildFineRecovery('3004');
    const recDir = path.join(tmp, 'recovery');
    fs.mkdirSync(recDir, { recursive: true });
    const recFresh = await prepareFineSelection(recDir, { truth: recTruth, baseline: recBaseline });
    const rec = selectReviewTargets(recBaseline, catalog, recFresh.fresh.contexts, {
      review: recFresh.fresh.review, modelSha256: recFresh.modelSha256, disambiguate: true,
    });
    assert.equal(rec.ok, true, JSON.stringify(rec.errors));
    assert.deepEqual(rec.selectedPartIds, ['target'], '第二布局真实误装也必须命中');
    assert.equal(rec.stats.geometryVeto, false);

    const correctBaseline = buildFineRecovery('3004');
    const correctDir = path.join(tmp, 'correct');
    fs.mkdirSync(correctDir, { recursive: true });
    const correctFresh = await prepareFineSelection(correctDir, {
      truth: correctBaseline, baseline: correctBaseline,
    });
    const correct = selectReviewTargets(correctBaseline, catalog, correctFresh.fresh.contexts, {
      review: correctFresh.fresh.review, modelSha256: correctFresh.modelSha256, disambiguate: true,
    });
    assert.equal(correct.ok, true, JSON.stringify(correct.errors));
    assert.equal(correct.stats.geometryVeto, true, '第二布局正确基线同样否决盒投影伪影');
    assert.deepEqual(correct.selectedPartIds, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('43B 最终集成：缺 DAT / 不支持姿态 / 预算不足一律弃权，回退旧判断并说明局限', async () => {
  const tmp = mkTmp();
  try {
    const baseline = buildFineBoard('3004');
    const truth = buildFineBoard('3004');
    const { fresh, modelSha256 } = await prepareFineSelection(tmp, { truth, baseline });
    const missingDat = selectReviewTargets(baseline, catalog, fresh.contexts, {
      review: fresh.review, modelSha256, disambiguate: true, resolve: () => null,
    });
    assert.equal(missingDat.ok, true, JSON.stringify(missingDat.errors));
    assert.equal(missingDat.stats.geometryVeto, false, '缺 DAT 不得否决任何疑点');
    assert.deepEqual(missingDat.selectedPartIds, ['railS'], '保守回退旧判断');
    assert.ok(missingDat.warnings.some((w) => w.code === 'fine-geometry-verification-unavailable'));
    assert.ok(missingDat.limitations.some((s) => s.includes('缺 DAT')));

    const cloned = structuredClone(baseline);
    cloned.subassemblies = [{ id: 'forced', parts: ['postA'], restAngle: 30 }];
    const prepSink = createIssueSink();
    const prep = prepareContexts(baseline, catalog, resolveCatalogPartsMap(catalog), fresh.contexts, CORRECTION_EVIDENCE_THRESHOLDS, prepSink);
    const prepared = prep.prepared.filter((v) => v.usable === true);
    const poseOut = verifySelectionGeometry(cloned, catalog, prepared);
    assert.equal(poseOut.available, false);
    assert.ok(poseOut.reasonCodes.includes('unsupported-pose'));

    const budgetOut = verifySelectionGeometry(baseline, catalog, prepared, {
      thresholds: { maxViews: 1 },
    });
    assert.equal(budgetOut.available, false);
    assert.ok(budgetOut.reasonCodes.includes('view-budget-exceeded'));
    assert.ok(VERIFY_SELECTION_GEOMETRY_THRESHOLDS.minIndependentGroups >= 2);

    // 越界投影（真实 DAT 凸点超出取景框）同样必须弃权：保守不否决。
    const clippedBaseline = buildRecovery('3004');
    const clippedDir = path.join(tmp, 'clipped');
    fs.mkdirSync(clippedDir, { recursive: true });
    const clippedFresh = await prepareFineSelection(clippedDir, {
      truth: clippedBaseline, baseline: clippedBaseline,
    });
    const clipped = selectReviewTargets(clippedBaseline, catalog, clippedFresh.fresh.contexts, {
      review: clippedFresh.fresh.review, modelSha256: clippedFresh.modelSha256, disambiguate: true,
    });
    assert.equal(clipped.ok, true, JSON.stringify(clipped.errors));
    assert.equal(clipped.stats.geometryVeto, false, '存在裁切时不得否决任何疑点');
    assert.ok(clipped.stats.fineGeometryVerification.clippedViews > 0);
    assert.ok(clipped.warnings.some((w) => w.code === 'fine-geometry-verification-unavailable'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ───────────────────────── 43B final regression: spatial residual guard ───────────────────────── */

function buildSinglePartModel() {
  const b = createBuilder({ catalog, meta: { name: 'phase43-spatial-counterexample', front: '+z' } });
  b.add('3001', 1, { id: 'a', at: [0, 0, 0], step: 1 });
  return b.model();
}

function makeSpatialViews(model, { groups = 2, hole = false, protrusion = false } = {}) {
  const provider = createFineGeometryProvider(catalog);
  const items = [];
  for (const p of model.parts) {
    const wg = provider.worldTrianglesFor(p);
    if (!wg.triangles) throw new Error(`missing official DAT for ${p.part}`);
    items.push({ id: p.id, triangles: wg.triangles });
  }
  const warpStep = buildWarpTransformStep(SIZE, SIZE, FINE_IDENTITY_TRANSFORM);
  const views = [];
  for (let g = 1; g <= groups; g += 1) {
    const az = g === 1 ? 0 : 180;
    const baselineFrame = createBaselineProjectionFrame(model, catalog, {
      az, el: 0, w: SIZE, h: SIZE, pad: 0.2,
    });
    const fine = rasterizeFineView(items, baselineFrame, { allowExpand: true });
    const warped = warpFineRaster(fine, warpStep, SIZE, SIZE);
    const photoMask = Uint8Array.from(warped.mask);
    let photoFgPixels = 0;
    for (const v of photoMask) photoFgPixels += v;
    if (hole) {
      for (let y = 108; y < 116; y += 1) for (let x = 108; x < 116; x += 1) {
        const i = y * SIZE + x;
        if (photoMask[i] === 1) { photoMask[i] = 0; photoFgPixels -= 1; }
      }
    }
    if (protrusion) {
      // 找一块完全在精细轮廓之外的 8x8 背景区，人为造成局部突起。
      let px = -1; let py = -1;
      for (let y = 0; y <= SIZE - 8 && px < 0; y += 1) {
        for (let x = 0; x <= SIZE - 8; x += 1) {
          let empty = true;
          for (let dy = 0; dy < 8 && empty; dy += 1) for (let dx = 0; dx < 8; dx += 1) {
            if (warped.mask[(y + dy) * SIZE + x + dx] !== 0) { empty = false; break; }
          }
          if (empty) { px = x; py = y; break; }
        }
      }
      assert.ok(px >= 0, '需要在取景框内找到轮廓外背景块');
      for (let y = py; y < py + 8; y += 1) for (let x = px; x < px + 8; x += 1) {
        const i = y * SIZE + x;
        if (photoMask[i] === 0) { photoMask[i] = 1; photoFgPixels += 1; }
      }
    }
    views.push({
      usable: true, independenceGroup: g, baselineFrame, warpStep,
      w: SIZE, h: SIZE, photoMask, photoFgPixels,
    });
  }
  return views;
}

test('空间约束反例：8x8 内部缺口不再被误判为量化残差而清空全部疑点', () => {
  const model = buildSinglePartModel();
  const views = makeSpatialViews(model, { hole: true });
  const out = verifySelectionGeometry(model, catalog, views);
  assert.equal(out.available, false);
  assert.equal(out.explainsAllSilhouettes, false);
  assert.ok(out.reasonCodes.includes('residual-off-boundary-band'));
  assert.ok(out.reasonCodes.includes('residual-lacks-dual-boundary-support'));
  assert.equal(out.stats.residualPixels, 128, '两独立方向各 64 像素真实缺口');
  assert.equal(out.stats.offBandResidualPixels, 72, '缺口内部像素不在任何 1px 轮廓带内');
  assert.equal(out.stats.dualBoundaryResidualPixels, 0, '缺口没有任何双侧轮廓量化特征');
  assert.equal(out.stats.minDualBoundaryRatio, 0);
  // 原三道上限仍按原值计算，证明拒绝来自新增空间约束而非放宽/调老阈值。
  assert.equal(out.stats.maxBoundaryRatio, 0.055556);
  assert.equal(out.stats.maxForegroundRatio, 0.005634);
});

test('空间约束反例：局部轮廓外突起同样不能触发全模型否决', () => {
  const model = buildSinglePartModel();
  const views = makeSpatialViews(model, { protrusion: true });
  const out = verifySelectionGeometry(model, catalog, views);
  assert.equal(out.explainsAllSilhouettes, false);
  assert.ok(out.stats.offBandResidualPixels > 0 || out.stats.dualBoundaryResidualPixels === 0);
  assert.ok(out.reasonCodes.includes('residual-off-boundary-band')
    || out.reasonCodes.includes('residual-lacks-dual-boundary-support'));
});

test('阈值防绕过：minIndependentGroups 不能降到 2 以下，NaN 也不能放宽上限', () => {
  const model = buildSinglePartModel();
  const oneView = makeSpatialViews(model, { groups: 1 });
  const one = verifySelectionGeometry(model, catalog, oneView, { thresholds: { minIndependentGroups: 1 } });
  assert.equal(one.available, false);
  assert.equal(one.explainsAllSilhouettes, false);
  assert.ok(one.reasonCodes.includes('insufficient-independent-groups'));

  const holeViews = makeSpatialViews(model, { hole: true });
  const nan = verifySelectionGeometry(model, catalog, holeViews, {
    thresholds: {
      minIndependentGroups: NaN,
      maxBoundaryResidualRatio: NaN,
      maxForegroundResidualRatio: NaN,
      maxAbsoluteResidualPixels: NaN,
      maxViews: NaN,
      maxOffBandResidualPixels: NaN,
    },
  });
  assert.equal(nan.available, false);
  assert.equal(nan.explainsAllSilhouettes, false);
  assert.ok(nan.reasonCodes.includes('residual-off-boundary-band'));

  const cleanViews = makeSpatialViews(model);
  const clean = verifySelectionGeometry(model, catalog, cleanViews);
  assert.equal(clean.available, true, '无缺口真实 DAT 基线仍应通过（真实 baseline 正例）');
  assert.equal(clean.explainsAllSilhouettes, true);
  assert.equal(clean.stats.offBandResidualPixels, 0);
  assert.equal(clean.stats.minDualBoundaryRatio, 1);
});
