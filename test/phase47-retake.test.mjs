/**
 * Phase 47 C — 补拍增量复核与真实消歧诊断（只读、同步、无 CLI 依赖）。
 *
 * 全部夹具来自生产目录、生产 builder、生产固定基准投影与真实 LDraw 精细三角面；
 * 每个 context 的 registration.owners 由生产 warp 逐位复现，`prepareContexts` 可直接消费。
 * 正例先调用 `diagnoseStructureCamera` 的可区分建议选一个独立新方向，再用真实合成帧
 * 复拍并实测前后名次/票数/像素变化。没有任何实物成绩、`.tmp` 输入或硬编码答案。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts } from '../src/core/core.js';
import {
  createBaselineProjectionFrame,
  projectVisibleOwnersWithFrame,
} from '../src/core/repair/visibility.js';
import { REGISTER_PAD, buildWarpTransformStep } from '../src/core/photos/register-views.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView } from '../src/core/photos/fine-part-raster.js';
import { rankStructure, STRUCTURE_EVIDENCE_THRESHOLDS } from '../src/core/photos/structure-evidence.js';
import { diagnoseStructureCamera, STRUCTURE_CAMERA_LIMITS } from '../src/core/photos/structure-camera.js';
import {
  compareRetakeEvidence,
  RETAKE_EVIDENCE_FORMAT,
} from '../src/core/photos/structure-retake.js';
import { validateStageEnvelope } from '../src/core/repair/review-structure.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CATALOG = {
  parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts),
  colors: read('catalog/colors.json').colors,
};
const clone = (v) => JSON.parse(JSON.stringify(v));
const sha64 = (tag) => createHash('sha256').update(String(tag)).digest('hex');

/* ───────────────────────── fixture helpers ───────────────────────── */

function makeModel(puts) {
  const b = createBuilder({ catalog: CATALOG, meta: { name: 'phase47-retake-fixture' } });
  for (const [part, color, opts] of puts) {
    const placed = b.add(part, color, opts);
    assert.ok(placed && placed.id === opts.id, `builder add ${opts.id} 失败`);
  }
  return b.model();
}

function warpOwners(srcOwners, w, h, transform) {
  const out = new Int32Array(w * h).fill(-1);
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, transform);
  for (let y = 0; y < h; y += 1) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) out[row + x] = srcOwners[sy * w + sx];
      sxF += ux;
      syF += uy;
    }
  }
  return out;
}

/**
 * 生产形状的 `{frame,registration}`。照片掩膜来自真实精细三角面（或 box 投影）在
 * 固定基准相机下的投影；owners/mask 与登记变换逐位一致，prepareContexts 可复现。
 */
function makeContext(baseModel, photoModel, {
  photoId, az, el = 8, roll = 0, w = 96, h = 96,
  transform = { scale: 0.85, dx: 8, dy: 8, roll: 0 },
  shaTag = null, shaOverride = null, source = 'fine', status = 'registered', degraded = false,
} = {}) {
  const bf = createBaselineProjectionFrame(baseModel, CATALOG, { az, el: el > 90 ? 90 : el, w, h, pad: REGISTER_PAD });
  const boxBase = projectVisibleOwnersWithFrame(baseModel, CATALOG, bf, { allowExpand: false });
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, transform);
  const mask = new Uint8Array(w * h);
  let raster;
  if (source === 'box') {
    raster = projectVisibleOwnersWithFrame(photoModel, CATALOG, bf, { allowExpand: true });
  } else {
    const provider = createFineGeometryProvider(CATALOG);
    const items = photoModel.parts
      .filter((p) => CATALOG.parts[p.part] && CATALOG.parts[p.part].occupies !== false)
      .map((p) => {
        const wt = provider.worldTrianglesFor(p);
        assert.ok(wt.triangles, `fixture part ${p.part} 缺官方精细三角面: ${wt && wt.reason}`);
        return { id: p.id, triangles: wt.triangles };
      });
    raster = rasterizeFineView(items, bf, { allowExpand: true });
  }
  for (let y = 0; y < h; y += 1) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    for (let x = 0; x < w; x += 1) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      const lx = sx - raster.offX;
      const ly = sy - raster.offY;
      if (lx >= 0 && lx < raster.rw && ly >= 0 && ly < raster.rh && raster.mask[ly * raster.rw + lx]) {
        mask[y * w + x] = 1;
      }
      sxF += ux;
      syF += uy;
    }
  }
  const owners = warpOwners(boxBase.owners, w, h, transform);
  const digest = shaOverride || sha64(shaTag || photoId);
  const poseEl = el > 90 ? 90 : el;
  const frame = {
    photoId, kind: 'exterior', sha256: digest, az, el: poseEl, roll, rollLocked: true,
    w, h, rgba: new Uint8Array(w * h * 4), mask, degraded,
  };
  const registration = {
    photoId, sha256: digest, kind: 'exterior', w, h, status, reasons: [],
    pose: { az, el: poseEl, roll: transform.roll }, iou: 0.85, initialIoU: 0.85,
    transform: { ...transform }, owners, ids: boxBase.ids.slice(),
  };
  return { frame, registration };
}

function makeViews(base, photoModel, azs, opts = {}) {
  return azs.map((az, i) => makeContext(base, photoModel, { photoId: `v${i}`, az, ...opts }));
}

const DROP_KEYS = new Set([
  'owners', 'ids', 'rgba', 'mask', 'masks', 'image', 'images', 'pixel', 'pixels',
  'file', 'files', 'path', 'paths', 'dir', 'maskDir', 'photoFile', 'photoSha256',
  'buffer', 'buffers', 'raw', 'bytes', 'model', 'patch', 'edits', 'snapshot',
  'context', 'contexts', 'frame', 'frames', 'registration', 'tmp', 'temp',
  'timestamp', 'time', 'date', 'startedAt', 'finishedAt', 'durationMs', '_conflictKeys',
]);

function scanDropKeys(value, hits = [], depth = 0) {
  if (depth > 16 || value === null || value === undefined) return hits;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) { hits.push('buffer'); return hits; }
  if (Array.isArray(value)) { for (const item of value) scanDropKeys(item, hits, depth + 1); return hits; }
  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (DROP_KEYS.has(key) && (typeof item === 'string' || Array.isArray(item) || (item && typeof item === 'object'))) hits.push(key);
      scanDropKeys(item, hits, depth + 1);
    }
  }
  return hits;
}

function hashInputs(model, contexts, hypotheses, options) {
  const h = createHash('sha256');
  h.update(JSON.stringify(model));
  for (const ctx of contexts) {
    h.update(String(ctx.frame.photoId));
    h.update(Buffer.from(ctx.frame.mask));
    h.update(Buffer.from(ctx.frame.rgba || new Uint8Array(0)));
    const owners = ctx.registration.owners;
    h.update(Buffer.from(owners.buffer, owners.byteOffset, owners.byteLength));
    h.update(JSON.stringify({ ...ctx.registration, owners: null }));
    h.update(JSON.stringify(ctx.frame, (k, v) => (k === 'mask' || k === 'rgba' ? undefined : v)));
  }
  h.update(JSON.stringify(hypotheses ?? null));
  h.update(JSON.stringify(options ?? null));
  return h.digest('hex');
}

function assertProtocol(res, expectOk = true) {
  assert.equal(res.format, RETAKE_EVIDENCE_FORMAT);
  assert.equal(res.ok, expectOk, JSON.stringify(res.errors));
  assert.equal(res.applied, 0);
  assert.equal(res.identityAccepted, false);
  assert.ok(Array.isArray(res.errors));
  assert.ok(Array.isArray(res.warnings));
  assert.equal(typeof res.stats.truncated, 'boolean');
  assert.equal(res.conclusion.resolved, false);
  assert.equal(res.conclusion.diagnosticOnly, true);
  const sinks = { errors: [], warnings: [], errorSeen: new Set(), warningSeen: new Set() };
  const envelope = validateStageEnvelope(res, 'retake', sinks);
  assert.equal(envelope.protocolOk, true, JSON.stringify(sinks.errors));
  assert.equal(envelope.ok, expectOk, JSON.stringify(sinks.errors));
  assert.deepEqual(scanDropKeys(res), []);
  const text = JSON.stringify(res);
  for (const token of ['"frame"', '"frames"', '"registration"', '"contexts"', '"mask"', '"owners"', '"rgba"', '"pixels"', '"path"', '"file"', '"dir"', '"model"']) {
    assert.ok(!text.includes(token), `report must not contain ${token}`);
  }
  assert.ok(text.length < 300_000, `report unexpectedly large: ${text.length}`);
}

/* ───────────────────────── shared fixtures ───────────────────────── */

function baseModel() {
  return makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
  ]);
}

function roundTruth() {
  return makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
    ['3062b', 4, { id: 'm', on: 'deck', stud: 10, step: 3 }],
  ]);
}

function roundCandidates(truth) {
  const m = truth.parts.find((p) => p.id === 'm');
  return [
    { id: 'h_round', kind: 'add', removeIds: [], addParts: [clone(m)] },
    { id: 'h_brick', kind: 'add', removeIds: [], addParts: [clone({ ...m, part: '3005' })] },
  ];
}

function farCandidate(truth) {
  const m = truth.parts.find((p) => p.id === 'm');
  return { id: 'h_far', kind: 'add', removeIds: [], addParts: [clone({ ...m, id: 'z', part: '3004', at: [8, 0, 8] })] };
}

/* ───────────────────────── tests ───────────────────────── */

test('47C-01: 按相机可区分建议补拍一张独立新视角，实测前后支持/净像素与竞争对差异改善，但不声称已解决', () => {
  const base = baseModel();
  const truth = roundTruth();
  const hyps = roundCandidates(truth);
  const originals = makeViews(base, truth, [0, 90, 180, 270]);
  const before = rankStructure(base, CATALOG, originals, hyps);
  assert.equal(before.ok, true);
  assert.equal(before.decision, 'ambiguous');
  assert.equal(before.bestId, null);

  const camera = diagnoseStructureCamera(base, CATALOG, originals, hyps, before);
  assert.equal(camera.ok, true);
  const suggestion = camera.retakes.find((r) => r.distinguishing === 'predicted-fine-geometry'
    && r.action === 'shoot-new-direction');
  assert.ok(suggestion, '相机模块应给出可区分的新方向建议');
  const retake = makeContext(base, truth, {
    photoId: 'retake-guided', az: suggestion.az, el: suggestion.el, shaTag: 'retake-guided',
  });
  const contexts = [...originals, retake];
  const options = { retakeIds: ['retake-guided'] };
  const inputHash = hashInputs(base, contexts, hyps, options);
  const result = compareRetakeEvidence(base, CATALOG, contexts, hyps, options);
  assertProtocol(result, true);
  assert.equal(hashInputs(base, contexts, hyps, options), inputHash, '输入不得被改写');

  assert.equal(result.stats.originalViews, 4);
  assert.equal(result.stats.retakeViews, 1);
  assert.equal(result.stats.newIndependentGroups, 1);
  assert.equal(result.conclusion.status, 'measured-separation');
  assert.deepEqual(result.stats.blockers, []);
  const rv = result.retakeViews[0];
  assert.equal(rv.photoId, 'retake-guided');
  assert.equal(rv.pose.az, suggestion.az);
  assert.equal(rv.pose.el, suggestion.el);
  assert.equal(rv.newIndependentDirection, true);
  assert.equal(rv.usable, true);
  assert.equal(result.pairs.length, 1);
  const pair = result.pairs[0];
  assert.equal(pair.measuredDifference, true);
  assert.ok(pair.maxAbsDifference >= STRUCTURE_CAMERA_LIMITS.minPairDiffPixels);
  assert.equal(pair.independentGroups, 1);
  assert.equal(pair.retakeEvidence.length, 1);
  const row = pair.retakeEvidence[0];
  assert.equal(row.photoId, 'retake-guided');
  assert.ok(row.aVerdict === 'support' || row.bVerdict === 'support');
  assert.equal(row.deltaNet, row.aNet - row.bNet);

  const byId = new Map(result.candidates.map((c) => [c.id, c]));
  const productionAfter = rankStructure(base, CATALOG, contexts, hyps);
  const beforeOrder = new Map(before.ranked.map((row, i) => [row.id, i + 1]));
  const afterOrder = new Map(productionAfter.ranked.map((row, i) => [row.id, i + 1]));
  assert.equal(beforeOrder.size, hyps.length);
  assert.equal(afterOrder.size, hyps.length);
  for (const c of result.candidates) {
    assert.equal(c.before.rank, beforeOrder.get(c.id), '前置名次必须等于生产 rankStructure 顺序');
    assert.equal(c.after.rank, afterOrder.get(c.id), '后置名次必须等于生产 rankStructure 顺序');
    assert.equal(c.after.support, c.before.support + 1);
    assert.ok(c.after.net > c.before.net);
    assert.equal(c.originalRegressVotes.count, 0);
    assert.equal(c.originalRegressVotes.preserved, true);
  }
  assert.equal(byId.get('h_round').after.rank, 1);
  assert.deepEqual(result, compareRetakeEvidence(base, CATALOG, contexts, hyps, options), '同输入确定性');
});

test('47C-02: 同 SHA 的重复补拍不增加独立票，不产生实测提升', () => {
  const base = baseModel();
  const truth = roundTruth();
  const hyps = roundCandidates(truth);
  const originals = makeViews(base, truth, [0, 90, 180, 270]);
  const dup = makeContext(base, truth, {
    photoId: 'dup-sha', az: 0, shaOverride: originals[0].frame.sha256,
  });
  const contexts = [...originals, dup];
  const result = compareRetakeEvidence(base, CATALOG, contexts, hyps, { retakeIds: ['dup-sha'] });
  assertProtocol(result, true);
  assert.ok(result.stats.duplicates.sameShaRetakes >= 1);
  assert.equal(result.stats.newIndependentGroups, 0);
  assert.equal(result.conclusion.status, 'blocked');
  assert.ok(result.stats.blockers.includes('no-new-independent-view'));
  assert.ok(result.pairs.every((p) => p.measuredDifference === false));
  assert.equal(result.conclusion.resolved, false);
});

test('47C-03: 跨 0°、极点塌缩与经补拍桥接的重复按球面规则归并，不冒充独立视角', () => {
  const base = baseModel();
  const truth = roundTruth();
  const hyps = [roundCandidates(truth)[0]];
  const originals = [
    makeContext(base, base, { photoId: 'o0', az: 350, el: 0 }),
    makeContext(base, base, { photoId: 'o1', az: 90, el: 0 }),
  ];
  const wrap = makeContext(base, base, { photoId: 'wrap', az: 10, el: 0, shaTag: 'wrap' });
  const poleA = makeContext(base, base, { photoId: 'poleA', az: 0, el: 89, shaTag: 'poleA' });
  const poleB = makeContext(base, base, { photoId: 'poleB', az: 180, el: 89, shaTag: 'poleB' });
  const bridge = makeContext(base, base, { photoId: 'bridge', az: 25, el: 0, shaTag: 'bridge' });
  const contexts = [...originals, wrap, poleA, poleB, bridge];
  const result = compareRetakeEvidence(base, CATALOG, contexts, hyps, {
    retakeIds: ['wrap', 'poleA', 'poleB', 'bridge'],
  });
  assertProtocol(result, true);
  const byId = new Map(result.retakeViews.map((v) => [v.photoId, v]));
  const wrapView = byId.get('wrap');
  assert.ok(wrapView.nearDirectionWith.some((r) => r.photoId === 'o0' && r.crossZeroWrap === true));
  assert.equal(wrapView.newIndependentDirection, false);
  assert.ok(byId.get('poleA').nearDirectionWith.some((r) => r.photoId === 'poleB' && r.poleCollapsed === true));
  assert.equal(byId.get('bridge').bridgedToOriginal, true);
  assert.equal(byId.get('bridge').newIndependentDirection, false);
  // 极点对彼此塌缩为同一组；相对原视角它仍是一组新方向，但只计一次独立增量。
  assert.equal(byId.get('poleA').newIndependentDirection, true);
  assert.equal(byId.get('poleB').newIndependentDirection, true);
  assert.equal(result.stats.newIndependentGroups, 1);
  assert.equal(result.conclusion.resolved, false);
});

test('47C-04: 原反对票完整保留；补拍证据与原证据冲突时保守阻断', () => {
  const base = baseModel();
  const truth = roundTruth();
  const hyps = [...roundCandidates(truth), farCandidate(truth)];
  const originals = makeViews(base, truth, [0, 90, 180, 270]);
  // 故意用与真值相反的补拍帧（没有 m），应给 h_round/h_brick 新增回退，而不是抹掉原反对票。
  const conflicting = makeContext(base, base, { photoId: 'conflict', az: 45, el: 35, shaTag: 'conflict' });
  const contexts = [...originals, conflicting];
  const result = compareRetakeEvidence(base, CATALOG, contexts, hyps, { retakeIds: ['conflict'] });
  assertProtocol(result, true);
  const byId = new Map(result.candidates.map((c) => [c.id, c]));
  const far = byId.get('h_far');
  assert.ok(far.before.regress > 0);
  assert.equal(far.originalRegressVotes.count, far.before.regress);
  assert.equal(far.originalRegressVotes.preserved, true);
  assert.equal(far.after.regress >= far.before.regress, true);
  assert.equal(result.conclusion.resolved, false);
  assert.equal(result.conclusion.status, 'blocked');
  assert.ok(result.stats.blockers.length > 0);
});

test('47C-05: 本就不可区分的候选，补拍后仍不区分，保留无改进结论', () => {
  const base = baseModel();
  const truth = roundTruth();
  const hyps = roundCandidates(truth);
  // 方盒投影下 3062b 与 3005 同盒同形：真实新方向也无法用二值轮廓区分。
  const originals = makeViews(base, truth, [0, 90, 180, 270], { source: 'box' });
  const retake = makeContext(base, truth, { photoId: 'box-retake', az: 135, el: 0, shaTag: 'box-retake', source: 'box' });
  const result = compareRetakeEvidence(base, CATALOG, [...originals, retake], hyps, { retakeIds: ['box-retake'] });
  assertProtocol(result, true);
  assert.ok(result.pairs.length >= 1);
  assert.ok(result.pairs.every((p) => p.measuredDifference === false));
  assert.equal(result.conclusion.status, 'blocked');
  assert.ok(result.stats.blockers.includes('no-measured-separation'));
  assert.equal(result.conclusion.resolved, false);
});

test('47C-06: 误标补拍 id 失败关闭，返回可核验错误码', () => {
  const base = baseModel();
  const truth = roundTruth();
  const hyps = roundCandidates(truth);
  const contexts = makeViews(base, truth, [0, 90, 180, 270]);
  const result = compareRetakeEvidence(base, CATALOG, contexts, hyps, { retakeIds: ['ghost-retake'] });
  assertProtocol(result, false);
  assert.ok(result.errors.some((e) => e.code === 'invalid-retake-id'));
  assert.deepEqual(result.stats.invalidRetakeIds, ['ghost-retake']);
  assert.equal(result.conclusion.status, 'blocked');
});

test('47C-07: 补拍配准不确定只作证据损失，不升级结论', () => {
  const base = baseModel();
  const truth = roundTruth();
  const hyps = roundCandidates(truth);
  const originals = makeViews(base, truth, [0, 90, 180, 270]);
  const weak = makeContext(base, truth, {
    photoId: 'weak', az: 135, el: 0, shaTag: 'weak', status: 'uncertain',
  });
  const result = compareRetakeEvidence(base, CATALOG, [...originals, weak], hyps, { retakeIds: ['weak'] });
  assertProtocol(result, true);
  assert.ok(result.stats.unusableRetakes >= 1);
  assert.ok(result.stats.evidenceLoss.includes('retake-unusable'));
  assert.equal(result.conclusion.status, 'blocked');
  assert.equal(result.conclusion.resolved, false);
});

test('47C-08: 上游截断标记贯通前后评分，阻止任何唯一化声称', () => {
  const base = baseModel();
  const truth = roundTruth();
  const hyps = roundCandidates(truth);
  const originals = makeViews(base, truth, [0, 90, 180, 270]);
  const retake = makeContext(base, truth, { photoId: 'trunc-retake', az: 135, el: 0, shaTag: 'trunc-retake' });
  const result = compareRetakeEvidence(base, CATALOG, [...originals, retake], hyps, {
    retakeIds: ['trunc-retake'], truncated: true,
  });
  assertProtocol(result, true);
  assert.equal(result.stats.truncated, true);
  assert.equal(result.stats.before.truncated, true);
  assert.equal(result.stats.after.truncated, true);
  assert.ok(result.stats.blockers.includes('truncated'));
  assert.equal(result.conclusion.status, 'blocked');
  assert.equal(result.conclusion.resolved, false);
});

test('47C-09: 空候选只给空诊断，不凭空构造竞争对或结论', () => {
  const base = baseModel();
  const truth = roundTruth();
  const originals = makeViews(base, truth, [0, 90, 180, 270]);
  const retake = makeContext(base, truth, { photoId: 'empty-hyps', az: 135, el: 0, shaTag: 'empty-hyps' });
  const result = compareRetakeEvidence(base, CATALOG, [...originals, retake], [], { retakeIds: ['empty-hyps'] });
  assertProtocol(result, true);
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.pairs, []);
  assert.ok(result.stats.blockers.includes('no-competing-pair'));
  assert.equal(result.conclusion.status, 'blocked');
  assert.equal(result.conclusion.resolved, false);
});

test('47C-10: 只读对照——输入字节前后不变、无敏感字段、输出有界、applied 恒 0', () => {
  const base = baseModel();
  const truth = roundTruth();
  const hyps = [...roundCandidates(truth), farCandidate(truth)];
  const originals = makeViews(base, truth, [0, 90, 180, 270]);
  const contexts = [...originals, makeContext(base, truth, { photoId: 'readonly', az: 135, el: 0, shaTag: 'readonly' })];
  const options = { retakeIds: ['readonly'] };
  const hashBefore = hashInputs(base, contexts, hyps, options);
  const modelBefore = JSON.stringify(base);
  const hypsBefore = JSON.stringify(hyps);
  const result = compareRetakeEvidence(base, CATALOG, contexts, hyps, options);
  assertProtocol(result, true);
  assert.equal(hashInputs(base, contexts, hyps, options), hashBefore);
  assert.equal(JSON.stringify(base), modelBefore);
  assert.equal(JSON.stringify(hyps), hypsBefore);
  assert.ok(result.stats.pairsCompared <= 12);
  assert.ok(result.stats.candidatesCompared <= 100);
  assert.ok(result.originalViews.every((v) => v.unchanged === true));
  assert.ok(result.stats.blockers.length === 0 || result.conclusion.resolved === false);
  assert.equal(result.conclusion.resolved, false);
});

/* ───────────────────────── 47C 跟进修正回归 ───────────────────────── */

function mixedCases() {
  const base = baseModel();
  const truth = roundTruth();
  const hyps = roundCandidates(truth);
  const originals = makeViews(base, truth, [0, 90, 180, 270]);
  return { base, truth, hyps, originals };
}

test('47C-11: 同组原片内差异（105°）不算增量；前置/后置混合组不再误判为已区分', () => {
  const { base, truth, hyps, originals } = mixedCases();
  const ret105 = makeContext(base, truth, { photoId: 'ret105', az: 105, el: 0, shaTag: 'ret105' });
  const ret45 = makeContext(base, truth, { photoId: 'ret45', az: 45, el: 0, shaTag: 'ret45' });
  const summary = [];
  for (const retakesFirst of [false, true]) {
    const retakes = [ret105, ret45];
    const contexts = retakesFirst ? [...retakes, ...originals] : [...originals, ...retakes];
    const options = { retakeIds: ['ret105', 'ret45'] };
    const result = compareRetakeEvidence(base, CATALOG, contexts, hyps, options);
    assertProtocol(result, true);
    assert.equal(result.conclusion.status, 'blocked');
    assert.equal(result.conclusion.resolved, false);
    assert.ok(result.stats.blockers.includes('no-measured-separation'));
    assert.ok(!result.stats.blockers.includes('support-lost'), '组号局部重排不得误报支持丢失');
    const pair = result.pairs[0];
    assert.equal(pair.measuredDifference, false);
    assert.ok(pair.retakeEvidence.every((r) => r.photoId !== 'ret105'), '原片组内观测不得进入增量证据');
    const raw = pair.observationsOutsideIncrement.find((r) => r.photoId === 'ret105');
    assert.ok(raw, '原组内差异只作披露');
    assert.ok(Math.abs(raw.deltaNet) >= STRUCTURE_CAMERA_LIMITS.minPairDiffPixels);
    assert.ok(raw.excludedReasons.includes('group-contains-original'));
    const rv = result.retakeViews.find((v) => v.photoId === 'ret105');
    assert.equal(rv.eligibleIncrement, false);
    assert.equal(rv.groupOriginals.length > 0, true);
    summary.push({ retakesFirst, newRankGroups: result.stats.newRankGroups });
  }
  assert.deepEqual(summary.map((s) => s.newRankGroups.length), [1, 1]);
});

test('47C-12: 局部组号需按后置轮原片成员披露；135° 正例在前/中/后均保持实测可分', () => {
  const { base, truth, hyps, originals } = mixedCases();
  const ret45 = makeContext(base, truth, { photoId: 'ret45', az: 45, el: 0, shaTag: 'ret45' });
  const ret135 = makeContext(base, truth, { photoId: 'ret135', az: 135, el: 0, shaTag: 'ret135' });
  // 45° 只有新组但零差异；前置/后置时其组内编号必须按本轮原片成员判定为 1 / 5。
  for (const [retakesFirst, expectedGroup] of [[false, 5], [true, 1]]) {
    const contexts = retakesFirst ? [ret45, ...originals] : [...originals, ret45];
    const result = compareRetakeEvidence(base, CATALOG, contexts, hyps, { retakeIds: ['ret45'] });
    assertProtocol(result, true);
    assert.deepEqual(result.stats.newRankGroups, [expectedGroup]);
    assert.equal(result.stats.newIndependentGroups, 1);
    assert.ok(!result.stats.blockers.includes('support-lost'));
    assert.equal(result.conclusion.status, 'blocked');
    assert.equal(result.pairs[0].measuredDifference, false);
  }
  // 135° 正例：前置与后置都必须 measured-separation，且新组 id 按本轮编号披露。
  for (const [retakesFirst, expectedGroup] of [[false, 5], [true, 1]]) {
    const contexts = retakesFirst ? [ret135, ...originals] : [...originals, ret135];
    const result = compareRetakeEvidence(base, CATALOG, contexts, hyps, { retakeIds: ['ret135'] });
    assertProtocol(result, true);
    assert.equal(result.conclusion.status, 'measured-separation');
    assert.deepEqual(result.stats.blockers, []);
    assert.deepEqual(result.stats.newRankGroups, [expectedGroup]);
    assert.equal(result.pairs[0].retakeEvidence[0].group, expectedGroup);
    assert.ok(result.pairs[0].maxAbsDifference >= STRUCTURE_CAMERA_LIMITS.minPairDiffPixels);
  }
  // 穿插：补拍放在原片之间，组号仍按语义判定。
  const interleaved = [originals[0], ret135, originals[1], originals[2], originals[3]];
  const interleavedResult = compareRetakeEvidence(base, CATALOG, interleaved, hyps, { retakeIds: ['ret135'] });
  assertProtocol(interleavedResult, true);
  assert.equal(interleavedResult.conclusion.status, 'measured-separation');
  assert.deepEqual(interleavedResult.stats.blockers, []);
});

test('47C-13: 同一新组内相反优势方向冲突时按组去重并阻断，不挑单张有利观测', () => {
  const { base, truth, hyps, originals } = mixedCases();
  const brickTruth = clone(truth);
  brickTruth.parts.find((p) => p.id === 'm').part = '3005';
  const retA = makeContext(base, truth, { photoId: 'retA', az: 135, el: 0, shaTag: 'retA' });
  const retB = makeContext(base, brickTruth, { photoId: 'retB', az: 135, el: 0, shaTag: 'retB' });
  const contexts = [...originals, retA, retB];
  const result = compareRetakeEvidence(base, CATALOG, contexts, hyps, { retakeIds: ['retA', 'retB'] });
  assertProtocol(result, true);
  assert.equal(result.stats.newIndependentGroups, 1, '同组近方向只计一次独立增量');
  assert.equal(result.conclusion.status, 'blocked');
  assert.ok(result.stats.blockers.includes('group-conflict'));
  assert.ok(result.pairs[0].groupConflicts.length > 0);
  assert.ok(result.pairs[0].groupConflicts[0].signs.length > 1);
  assert.equal(result.pairs[0].measuredDifference, false);
  assert.equal(result.pairs[0].retakeEvidence.length, 0);
});

test('47C-14: roll 缺失保持 null，已拟合与已声明分开披露', () => {
  const { base, truth, hyps, originals } = mixedCases();
  const fitted = makeContext(base, truth, { photoId: 'roll-fit', az: 135, el: 0, shaTag: 'roll-fit' });
  const declaredOnly = structuredClone(fitted);
  declaredOnly.frame.photoId = 'roll-declared';
  declaredOnly.registration.photoId = 'roll-declared';
  delete declaredOnly.frame.roll;
  const unknown = structuredClone(fitted);
  unknown.frame.photoId = 'roll-unknown';
  unknown.registration.photoId = 'roll-unknown';
  unknown.registration.status = 'uncertain';
  delete unknown.frame.roll;
  delete unknown.registration.pose.roll;
  const contexts = [...originals, fitted, declaredOnly, unknown];
  const result = compareRetakeEvidence(base, CATALOG, contexts, hyps, {
    retakeIds: ['roll-fit', 'roll-declared', 'roll-unknown'],
  });
  assertProtocol(result, true);
  const byId = new Map(result.retakeViews.map((v) => [v.photoId, v]));
  const fit = byId.get('roll-fit').pose;
  assert.equal(fit.fittedRoll, 0);
  assert.equal(fit.declaredRoll, 0);
  assert.equal(fit.rollSource, 'registered-fit');
  const declared = byId.get('roll-declared').pose;
  assert.equal(declared.fittedRoll, 0);
  assert.equal(declared.declaredRoll, null);
  assert.equal(declared.rollSource, 'registered-fit');
  const unk = byId.get('roll-unknown').pose;
  assert.equal(unk.roll, null);
  assert.equal(unk.declaredRoll, null);
  assert.equal(unk.fittedRoll, null);
  assert.equal(unk.rollSource, 'unknown');
  assert.equal(byId.get('roll-unknown').usable, false);
});

test('47C-15: 原视角列表超过 16 必须披露省略，不静默截断', () => {
  const { base, truth, hyps } = mixedCases();
  const originals = Array.from({ length: 18 }, (_, i) => makeContext(base, truth, {
    photoId: `wide${i}`, az: i * 20, el: 8, shaTag: `wide${i}`,
  }));
  const retake = makeContext(base, truth, { photoId: 'wide-ret', az: 135, el: 0, shaTag: 'wide-ret' });
  const result = compareRetakeEvidence(base, CATALOG, [...originals, retake], hyps, { retakeIds: ['wide-ret'] });
  assertProtocol(result, true);
  assert.equal(result.stats.originalViews, 18);
  assert.equal(result.originalViews.length, 16);
  assert.equal(result.stats.originalViewsOmitted, 2);
  assert.equal(result.stats.coverageLimited, true);
  assert.ok(result.stats.evidenceLoss.includes('original-views-omitted'));
  assert.ok(result.stats.uncheckedScope.includes('original-views-beyond-cap'));
  assert.ok(result.stats.blockers.includes('original-views-omitted'));
  assert.equal(result.conclusion.resolved, false);
});

test('47C-16: 竞争对超过上限先全量枚举再截取，遗漏数按全量统计', () => {
  const { base, truth, originals } = mixedCases();
  const seed = roundCandidates(truth)[0];
  const hyps = Array.from({ length: 14 }, (_, i) => ({
    ...clone(seed), id: `dup${String(i).padStart(2, '0')}`,
  }));
  const retake = makeContext(base, truth, { photoId: 'cap-ret', az: 135, el: 0, shaTag: 'cap-ret' });
  const result = compareRetakeEvidence(base, CATALOG, [...originals, retake], hyps, { retakeIds: ['cap-ret'] });
  assertProtocol(result, true);
  assert.equal(result.pairs.length, 12);
  assert.equal(result.stats.pairsCompared, 12);
  assert.equal(result.stats.pairsUnchecked, 91 - 12);
  assert.ok(result.stats.blockers.includes('pairs-unchecked'));
  assert.ok(result.stats.coverageLimited);
  assert.equal(result.conclusion.status, 'blocked');
  assert.equal(result.conclusion.resolved, false);
});

test('47C-17: near-tie 与未覆盖都不得让下游 E 把实测差异当唯一结论', () => {
  const { base, truth, hyps } = mixedCases();
  const originals = makeViews(base, truth, [0, 90, 180, 270], { w: 48, h: 48 });
  const before = rankStructure(base, CATALOG, originals, hyps);
  assert.ok(before.reasons.includes('near-tie'));
  const retake = makeContext(base, truth, {
    photoId: 'near-ret', az: 135, el: 0, w: 48, h: 48, shaTag: 'near-ret',
  });
  const result = compareRetakeEvidence(base, CATALOG, [...originals, retake], hyps, { retakeIds: ['near-ret'] });
  assertProtocol(result, true);
  assert.ok(result.stats.blockers.includes('near-tie-unresolved'));
  assert.equal(result.conclusion.status, 'blocked');
  assert.equal(result.conclusion.resolved, false);
  assert.ok(result.pairs.some((p) => p.beforeRelation === 'near-tie'));
});

/* ───────────────────────── 47C 第二次跟进：同组聚合与部分分离 ───────────────────────── */

function renameRetakes(base, truth, ids) {
  return [-15, 0].map((el, i) => makeContext(base, truth, {
    photoId: ids[i], az: 45, el, shaTag: `cam-45-${el}`,
  }));
}

test('47C-18: 同组两张相容观测按最小支持差汇总，不因标识重命名改变结论', () => {
  const { base, truth, hyps, originals } = mixedCases();
  const results = [];
  for (const ids of [['a', 'z'], ['z', 'a']]) {
    const retakes = renameRetakes(base, truth, ids);
    const contexts = [...originals, ...retakes];
    const before = rankStructure(base, CATALOG, originals, hyps);
    const after = rankStructure(base, CATALOG, contexts, hyps);
    assert.equal(before.decision, 'ambiguous');
    assert.equal(after.decision, 'ambiguous');
    const options = { retakeIds: ids };
    const result = compareRetakeEvidence(base, CATALOG, contexts, hyps, options);
    assertProtocol(result, true);
    assert.equal(result.conclusion.status, 'measured-separation');
    assert.deepEqual(result.stats.blockers, []);
    assert.equal(result.stats.newIndependentGroups, 1);
    const pair = result.pairs[0];
    assert.equal(pair.measuredDifference, true);
    assert.equal(pair.maxAbsDifference, 15);
    assert.equal(pair.groupSummaries.length, 1);
    assert.equal(pair.groupSummaries[0].observedViews, 2);
    assert.equal(pair.groupSummaries[0].minSupportDifference, 15);
    assert.equal(pair.retakeEvidence.length, 2, '原始观测逐张保留，实际贡献另列');
    assert.equal(pair.retakeEvidence.filter((r) => r.contributing).length, 1);
    const beforeOrder = new Map(before.ranked.map((row, i) => [row.id, i + 1]));
    const afterOrder = new Map(after.ranked.map((row, i) => [row.id, i + 1]));
    for (const c of result.candidates) {
      assert.equal(c.before.rank, beforeOrder.get(c.id));
      assert.equal(c.after.rank, afterOrder.get(c.id));
    }
    results.push({ ids, diff: pair.maxAbsDifference, contributing: pair.retakeEvidence.find((r) => r.contributing)?.deltaNet });
  }
  assert.equal(results[0].diff, results[1].diff);
  assert.equal(results[0].contributing, results[1].contributing);
});

test('47C-19: 补拍/原片输入顺序互换与清单顺序互换不改变同组聚合结论', () => {
  const { base, truth, hyps, originals } = mixedCases();
  const variants = [
    { ids: ['a', 'z'], first: false },
    { ids: ['z', 'a'], first: false },
    { ids: ['a', 'z'], first: true },
    { ids: ['z', 'a'], first: true },
  ];
  for (const v of variants) {
    const retakes = renameRetakes(base, truth, v.ids);
    const contexts = v.first ? [...retakes, ...originals] : [...originals, ...retakes];
    const result = compareRetakeEvidence(base, CATALOG, contexts, hyps, { retakeIds: v.ids });
    assertProtocol(result, true);
    assert.equal(result.conclusion.status, 'measured-separation');
    assert.deepEqual(result.stats.blockers, []);
    assert.equal(result.pairs[0].maxAbsDifference, 15);
    assert.equal(result.pairs[0].groupSummaries[0].observedViews, 2);
    assert.ok(!result.stats.blockers.includes('support-lost'));
  }
});

test('47C-20: 同 SHA 多次声明且证据冲突，不凭命名绕过组内冲突', () => {
  const { base, truth, hyps, originals } = mixedCases();
  const brickTruth = clone(truth);
  brickTruth.parts.find((p) => p.id === 'm').part = '3005';
  for (const ids of [['shaA', 'shaB'], ['shaB', 'shaA']]) {
    const a = makeContext(base, truth, { photoId: ids[0], az: 135, el: 0, shaTag: 'shared-sha' });
    const b = makeContext(base, brickTruth, { photoId: ids[1], az: 135, el: 0, shaTag: 'shared-sha' });
    const result = compareRetakeEvidence(base, CATALOG, [...originals, a, b], hyps, { retakeIds: ids });
    assertProtocol(result, true);
    assert.equal(result.stats.newIndependentGroups, 1);
    assert.equal(result.conclusion.status, 'blocked');
    assert.ok(result.stats.blockers.includes('group-conflict'));
    assert.equal(result.pairs[0].groupSummaries[0].distinctShaViews, 1);
    assert.equal(result.pairs[0].groupSummaries[0].observedViews, 2);
    assert.ok(result.pairs[0].groupConflicts.length > 0);
    assert.equal(result.pairs[0].measuredDifference, false);
  }
});

test('47C-21: 有测得差异但仍有未区分对时一律标记部分分离，不只靠恰好一对触发', () => {
  const { base, truth, originals } = mixedCases();
  const seed = roundCandidates(truth)[0];
  const hyps = [...roundCandidates(truth), { ...clone(seed), id: 'h_round_copy' }];
  const retake = makeContext(base, truth, { photoId: 'partial-ret', az: 135, el: 0, shaTag: 'partial-ret' });
  const result = compareRetakeEvidence(base, CATALOG, [...originals, retake], hyps, { retakeIds: ['partial-ret'] });
  assertProtocol(result, true);
  const measured = result.pairs.filter((p) => p.measuredDifference).length;
  assert.ok(measured >= 1);
  assert.ok(result.pairs.some((p) => !p.measuredDifference));
  assert.ok(result.stats.blockers.includes('partial-pair-separation'));
  assert.equal(result.conclusion.status, 'blocked');
  assert.equal(result.conclusion.resolved, false);
});
