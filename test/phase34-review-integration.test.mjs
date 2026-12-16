/**
 * Phase 34 E：独立验收用的跨阶段集成测试。
 *
 * 全部输入在临时目录中即时生成：合成 PNG、合成模型、仓库内已跟踪的目录。
 * 不读 private out/，不写用户模型，不访问网络/API/浏览器，不含绝对路径。
 * 覆盖：单张 isolated detail 被两个无关零件共用时的消歧/弃权；
 *      物理层在直接连接丢失时的真实拒绝（全局绕路不能洗白）；
 *      预算为 0 时“未试算”绝不等于 feasible；
 *      输入只读、结果确定、不产生 auto-confirm。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCanvas } from '@napi-rs/canvas';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { runPartReview } from '../src/core/photos/review-runner.js';
import { trialSubstitutions } from '../src/core/convert/trial-substitutions.js';

const W = 240;
const H = 180;
const REVIEW_FORMAT = 'brickkit-part-review/1';

function readRepoJson(rel) {
  return JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
}

function makeCatalog() {
  return {
    parts: mergeCatalogParts(
      readRepoJson('../catalog/parts-ldraw.json').parts,
      readRepoJson('../catalog/parts.json').parts,
    ),
    colors: readRepoJson('../catalog/colors.json').colors,
  };
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 一件一景：浅色纸面 + 单个深色矩形，稳定触发 detail-scan 的 isolated。 */
function writeIsolatedDetail(dir, name = 'detail.png') {
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, W, H);
  grad.addColorStop(0, '#ffffff');
  grad.addColorStop(0.6, '#f7f6f2');
  grad.addColorStop(1, '#eceae3');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = 'rgba(0,0,0,0.13)';
  ctx.fillRect(87, 61, 96, 74);
  ctx.fillStyle = '#1B2A34';
  ctx.fillRect(80, 55, 96, 74);
  const bytes = canvas.toBuffer('image/png');
  fs.writeFileSync(path.join(dir, name), bytes);
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/** 两个不同件号、彼此直接扣合的实例：基线合法，但共用一张 detail 照片。 */
function sharedEvidenceModel() {
  return {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'phase34-e-shared-detail' },
    parts: [
      { id: 'a', part: '3001', color: 0, at: [0, 0, 0], step: 1, evidence: ['SHARED'] },
      { id: 'b', part: '3003', color: 0, at: [0, 3, 0], step: 2, evidence: ['SHARED'] },
    ],
    steps: [{ n: 1, title: 'base' }, { n: 2, title: 'top' }],
  };
}

test('P34-E01 集成：one detail linked to two parts flags review, never confirms, and reports zero evaluated trials', async (t) => {
  const dir = tempDir(t, 'phase34-e-shared-');
  const sha = writeIsolatedDetail(dir);
  const model = sharedEvidenceModel();
  const photoSet = {
    format: 'brickbuild-photos',
    version: '0.2',
    photos: [{ id: 'SHARED', file: 'detail.png', kind: 'detail', width: W, height: H, sha256: sha }],
  };
  const catalog = makeCatalog();
  const before = JSON.stringify({ model, photoSet, catalog });

  const result = await runPartReview(model, photoSet, { dir, catalog, maxTrials: 10, topK: 5 });

  assert.equal(result.format, REVIEW_FORMAT);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.errors, []);
  for (const name of ['inputs', 'integrity', 'audit', 'scan', 'review', 'physical']) {
    assert.equal(result.stages[name].status, 'passed', name);
  }
  assert.equal(result.stages.appearance.status, 'not-requested');

  // A 层：真实像素扫描给出 isolated 区域，但顶部并列且链接模型候选为 comparison-only。
  const scanRow = result.scan.photos.find((row) => (row.photoId ?? row.id) === 'SHARED');
  assert.ok(scanRow, 'detail 照片必须出现在 scan 报告');
  assert.equal(scanRow.status, 'isolated');
  assert.equal(scanRow.rectNorm.length, 4);
  assert.ok(scanRow.topTieCount >= 1, '顶部并列必须暴露');
  assert.ok(scanRow.reasons.some((r) => r === 'components=1'));

  // C/D 层：同一张照片显式链接两个零件 -> overbroad，只能人工消歧，不得作为身份证据。
  const photo = result.photos.find((row) => row.id === 'SHARED');
  assert.ok(photo);
  assert.equal(photo.linkCount, 2);
  assert.equal(photo.overbroad.flagged, true);
  assert.ok(photo.flags.includes('overbroad-group-citation'));
  assert.equal(photo.visibleEvidence.evidenceKind, 'overbroad-view');
  assert.equal(photo.visibleEvidence.usableForIdentity, false);
  assert.equal(photo.visibleEvidence.identityAccepted, false);
  assert.ok(photo.scan.comparisonOnlyCount >= 1, '模型链接候选只能比较，不能算独立投票');
  assert.equal(photo.visibleEvidence.candidateParts.includes('3001'), false);
  assert.equal(photo.visibleEvidence.candidateParts.includes('3003'), false);

  const overbroadAction = result.actions.find((action) => action.code === 'overbroad-group-citation-manual');
  assert.ok(overbroadAction, '必须产生人工消歧动作');
  assert.deepEqual(overbroadAction.partIds, ['a', 'b']);
  assert.deepEqual(overbroadAction.photoIds, ['SHARED']);
  assert.ok(result.parts.every((part) => part.identityAccepted === false));
  assert.ok(result.parts.every((part) => part.visibleEvidence.usableViewCount === 0));
  assert.ok(result.parts.every((part) => part.candidates.every((c) => c.class === 'geometric-only')));

  // B 层：没有可用身份请求时 evaluated=0；必须明确标记为“未试算”，不得伪装成 feasible=0 的失败或成功。
  assert.equal(result.physical.noTrialsEvaluated, true);
  assert.equal(result.physical.trialEvaluation.reasonCode, 'no-trials-evaluated');
  assert.equal(result.physical.stats.evaluated, 0);
  assert.equal(result.physical.stats.byStatus.feasible, 0);
  assert.deepEqual(result.physical.trials, []);
  assert.equal(result.stats.noTrialsEvaluated, true);
  assert.equal(result.stats.physicalEvaluatedTrials, 0);
  assert.equal(result.stats.physicalTrials, 0);
  assert.equal(result.stats.appliedActions, 0);
  assert.equal(result.scopeAndLimitations.actionsApplied, false);
  assert.equal(result.scopeAndLimitations.acceptedHypothesesNotConfirmed, true);

  // 只读、确定性、无私有路径泄漏。
  assert.equal(JSON.stringify({ model, photoSet, catalog }), before);
  assert.deepEqual(
    await runPartReview(model, photoSet, { dir, catalog, maxTrials: 10, topK: 5 }),
    result,
  );
  const text = JSON.stringify(result);
  assert.deepEqual(JSON.parse(text), result);
  assert.equal(text.includes(dir), false);
});

test('P34-E02 物理真实拒绝：直接连接丢失即 rejection，全局绕路不算同一接缝成立', (t) => {
  const catalog = makeCatalog();
  const model = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'phase34-e-lost-connection' },
    parts: [
      { id: 'a', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
      { id: 'b', part: '3005', color: 1, at: [2, 3, 1], step: 1 },
      { id: 'd', part: '3005', color: 1, at: [0, 3, 0], step: 1 },
      { id: 'p', part: '3020', color: 1, at: [0, 6, 0], step: 1 },
    ],
    steps: [{ n: 1, title: 'all' }],
  };
  const swapped = JSON.parse(JSON.stringify(model));
  swapped.parts[0].part = '65551';
  const strict = { seamAudit: true, motionAudit: true, assemblyAudit: true, strictAssembly: true, submodel: true };
  assert.equal(validate(swapped, catalog, strict).ok, true, '全局校验仍能通过：必须靠直接邻居检查兜住');

  const before = JSON.stringify({ model, catalog });
  const result = trialSubstitutions(model, catalog, [{ partId: 'a', candidates: ['65551', '5174'] }], { maxTrials: 4 });

  assert.equal(JSON.stringify({ model, catalog }), before);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.stats.evaluated, 2);
  assert.deepEqual(result.stats.byStatus, { feasible: 1, rejected: 1, unverified: 0 });
  assert.equal(result.stats.changedModelParts, 0);

  const rejected = result.trials.find((trial) => trial.part === '65551');
  assert.equal(rejected.status, 'rejected');
  assert.ok(rejected.reasons.some((reason) => reason.startsWith('lost-direct-connection:')));
  assert.ok(rejected.lostNeighbors.includes('d'));
  assert.ok(rejected.candidateNeighbors.includes('b'), '候选仍有全局路径不能洗白丢失的接缝');

  const feasible = result.trials.find((trial) => trial.part === '5174');
  assert.equal(feasible.status, 'feasible');
  assert.ok(feasible.directNeighbors.includes('b'));
  assert.ok(feasible.directNeighbors.includes('d'));
  assert.ok(feasible.reasons.some((reason) => reason.includes('direct-neighbors-preserved')));
  assert.equal('model' in result || 'patched' in result || 'candidateModels' in result, false);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test('P34-E03 零预算：基线仍检查，但没有任何替换被评估，也没有 feasible', (t) => {
  const catalog = makeCatalog();
  const model = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'phase34-e-zero-budget' },
    parts: [
      { id: 'a', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
      { id: 'b', part: '3003', color: 1, at: [0, 3, 0], step: 2 },
    ],
    steps: [{ n: 1, title: 'base' }, { n: 2, title: 'top' }],
  };
  const before = JSON.stringify({ model, catalog });
  const result = trialSubstitutions(model, catalog, [{ partId: 'a', candidates: ['5174'] }], { maxTrials: 0 });

  assert.equal(JSON.stringify({ model, catalog }), before);
  assert.equal(result.ok, true);
  assert.equal(result.stats.baseline.ok, true);
  assert.equal(result.stats.evaluated, 0);
  assert.equal(result.stats.byStatus.feasible, 0);
  assert.equal(result.trials.length, 1);
  assert.equal(result.trials[0].status, 'unverified');
  assert.ok(result.trials[0].reasons.some((reason) => reason.startsWith('trial-budget-exhausted:')));
  assert.ok(result.warnings.some((warning) => warning.code === 'trial-budget-zero'));
  assert.ok(result.warnings.some((warning) => warning.code === 'trials-truncated'));
});

test('P34-E04 受控端到端：未锁定可行目标真正执行物理试换，只有指定几何候选且无写入', async (t) => {
  const dir = tempDir(t, 'phase34-e4-');
  const dirBefore = fs.readdirSync(dir);
  const all = readRepoJson('../catalog/parts-ldraw.json').parts;
  // 刻意只放三种目录件：两个目标实例 + 唯一同尺寸候选，杜绝无关 geometry-only 填充。
  const catalog = {
    parts: Object.fromEntries(['3022', '85984', '3563'].map((id) => [id, all[id]])),
    colors: readRepoJson('../catalog/colors.json').colors,
  };
  const model = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'phase34-e4-e2e' },
    parts: [
      { id: 'base', part: '3022', color: 0, at: [0, 0, 0], rot: 0, up: '+y', step: 1, status: 'inferred' },
      { id: 'cheese-l', part: '85984', color: 0, at: [0, 1, 0], rot: 0, up: '+y', step: 2, status: 'inferred', snap: { on: 'base', stud: 0, receptor: 0, rot: 0, up: '+y' } },
      { id: 'cheese-r', part: '85984', color: 0, at: [1, 1, 1], rot: 0, up: '+y', step: 3, status: 'inferred', snap: { on: 'base', stud: 3, receptor: 0, rot: 0, up: '+y' } },
    ],
    steps: [{ n: 1 }, { n: 2 }, { n: 3 }],
  };
  const photoSet = { format: 'brickbuild-photos', version: '0.2', photos: [] };
  const before = JSON.stringify({ model, photoSet, catalog });

  const result = await runPartReview(model, photoSet, { dir, catalog, maxTrials: 4, topK: 5 });

  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.errors, []);
  for (const name of ['inputs', 'integrity', 'audit', 'scan', 'review', 'physical']) {
    assert.equal(result.stages[name].status, 'passed', name);
  }
  assert.equal(result.stages.appearance.status, 'not-requested');

  // C 层只把两个未锁定目标送入试换，且每人只有唯一同姿态候选；没有连锁几何填充。
  assert.equal(result.stats.review.requests, 2);
  assert.equal(result.stats.review.uniqueTrials, 2);
  assert.equal(result.stats.review.trialBudgetExhausted, false);
  assert.equal(result.stats.review.overbroadPhotos, 0);
  assert.equal(result.stats.review.physicalCandidates, 0);
  assert.equal(result.stats.review.geometricOnlyCandidates, 2);
  assert.deepEqual(result.requests.map((request) => request.partId), ['cheese-l', 'cheese-r']);
  for (const request of result.requests) {
    assert.deepEqual(request.candidates, ['3563']);
    assert.equal(request.candidateDetails.length, 1);
    assert.equal(request.candidateDetails[0].class, 'geometric-only');
    assert.equal(request.candidateDetails[0].source, 'same-size-hidden');
    assert.equal(request.candidateDetails[0].geometrySupported, true);
    assert.equal(request.candidateDetails[0].exactSamePose, true);
    assert.equal(request.constraints.noAutomaticStatusChange, true);
    assert.equal(request.constraints.identityAccepted, false);
    assert.equal(request.baseline.effectiveLocked, false);
  }
  assert.deepEqual(
    result.parts.filter((part) => part.candidates.length > 0).map((part) => part.partId),
    ['cheese-l', 'cheese-r'],
  );

  // B 层确实执行了两次试换；feasible 只表示本次未拒绝，绝不写成确认。
  assert.equal(result.physical.stats.baseline.ok, true);
  assert.equal(result.physical.stats.evaluated, 2);
  assert.deepEqual(result.physical.stats.byStatus, { feasible: 2, rejected: 0, unverified: 0 });
  assert.equal(result.physical.noTrialsEvaluated, false);
  assert.equal(result.physical.trialEvaluation.reasonCode, null);
  assert.equal(result.physical.stats.changedModelParts, 0);
  assert.equal(result.physical.trials.length, 2);
  for (const trial of result.physical.trials) {
    assert.equal(trial.status, 'feasible');
    assert.ok(trial.reasons.some((reason) => reason.includes('direct-neighbors-preserved')));
    assert.ok(trial.reasons.some((reason) => reason.includes('snap-indices-valid')));
  }
  assert.ok(result.physical.partHypotheses.every((row) => row.hypotheses.length === 1
    && row.hypotheses[0].status === 'feasible'));
  assert.ok(result.parts.filter((part) => part.partId.startsWith('cheese-')).every((part) => {
    const raw = model.parts.find((candidate) => candidate.id === part.partId);
    return part.status === raw.status && part.identityAccepted === false;
  }));
  assert.equal(result.stats.appliedActions, 0);
  assert.equal(result.scopeAndLimitations.actionsApplied, false);
  assert.equal(result.scopeAndLimitations.acceptedHypothesesNotConfirmed, true);

  assert.equal(JSON.stringify({ model, photoSet, catalog }), before);
  assert.deepEqual(fs.readdirSync(dir), dirBefore, 'runner 不得在照片根目录写入文件');
  assert.deepEqual(
    await runPartReview(model, photoSet, { dir, catalog, maxTrials: 4, topK: 5 }),
    result,
  );
  assert.equal(JSON.stringify(result).includes(dir), false);
  assert.equal('model' in result || 'patched' in result || 'candidateModels' in result, false);
});
