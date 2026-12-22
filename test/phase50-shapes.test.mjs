/**
 * Phase 50A 单元/集成测试：`recognizePartShapes` 从已登记照片识别草稿中外形错误的零件，
 * 并按多视角精细三角面轮廓证据给出件号候选。
 *
 * 夹具全部自建（in-memory + 本测试程序生成的投影合成照片），不读隔离组/真实清点记录，
 * 不运行盲测。合成照片来自“真值模型”的真实 DAT 三角面投影（独立于草稿），再经与
 * registration 完全一致的 2D 相似变换 warp；registration.owners 逐像素复现草稿模型的
 * 方盒基线投影（与 prepareContexts 的 provenance 校验一致）。
 *
 * 覆盖（.tmp/orca50/contract.md + 任务要求）：
 *   1. 真实多视角成功正例（4 个独立方向，草稿 3003 实为 3039 → review-candidate 3039）。
 *   2. 重复方向 / 同向（≤20°）合并为 1 个独立组 → 不给 review-candidate。
 *   3. 同形异件（3022 与近同轮廓件 8442）→ ambiguous，不声称唯一候选。
 *   4. 预算截断（maxTrials 小）→ truncated:true 且不虚报。
 *   5. 保护锁（review 锁 / 模型 protectedPartIds / user-confirmed 观测锁）→ 绝不 review-candidate。
 *   6. 输入不变、确定性（逐字节一致）、紧凑输出（无缓冲/路径/帧）。
 *   7. “无轮廓误差”场景 → 全部 keep、noEvidence、ok:true、truncated:false。
 *   8. 输入校验：非法入参 ok:false；空 contexts 合法且弃权（ok:true）。
 *   9. 锁与新鲜复核缺失即失败关闭（fail closed）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { recognizePartShapes } from '../src/core/photos/recognize-part-shapes.js';
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts } from '../src/core/core.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView, warpFineRaster } from '../src/core/photos/fine-part-raster.js';
import {
  createBaselineProjectionFrame,
  projectVisibleOwnersWithFrame,
} from '../src/core/repair/visibility.js';
import { REGISTER_PAD, buildWarpTransformStep } from '../src/core/photos/register-views.js';
import { runPartReview } from '../src/core/photos/review-runner.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CATALOG = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};

const W = 128;
const H = 128;
const TRANSFORM = Object.freeze({ scale: 0.85, dx: 8, dy: 8, roll: 0 });
const POSITIVE_VIEWS = [[0, 10], [45, 10], [135, 10], [225, 10]];

const cloneDeep = (v) => JSON.parse(JSON.stringify(v));

/**
 * 自建场景：草稿模型 `base 3020` + `target <draftPart>`（立在底座上）。
 * 照片前景 mask 来自 `truthPart` 的真实 DAT 三角面投影（固定基准相机 + 已知 warp）。
 */
async function makeScene({ draftPart, truthPart, views = POSITIVE_VIEWS, modelMutation = null, photoMutation = null } = {}) {
  const builder = createBuilder({ catalog: CATALOG, meta: { name: 'phase50a-shapes-fixture', front: '+z' } });
  builder.add('3020', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  builder.add(draftPart, 2, { id: 'target', at: [0, 1, 0], step: 2 });
  const baseModel = builder.model();
  const model = modelMutation ? modelMutation(cloneDeep(baseModel)) : baseModel;
  const truthModel = {
    ...model,
    parts: model.parts.map((p) => (p.id === 'target' ? { ...p, part: truthPart } : p)),
  };
  const provider = createFineGeometryProvider(CATALOG);
  const itemsOf = (m) => m.parts
    .filter((p) => CATALOG.parts[p.part] && CATALOG.parts[p.part].occupies !== false)
    .map((p) => {
      const w = provider.worldTrianglesFor(p);
      assert.ok(w.triangles, `fixture: 真值/草稿 ${p.part} 缺真实 DAT`);
      return { id: p.id, triangles: w.triangles };
    });
  const trStep = buildWarpTransformStep(W, H, TRANSFORM);

  const contexts = [];
  for (const [az, el] of views) {
    const bf = createBaselineProjectionFrame(model, CATALOG, { az, el, w: W, h: H, pad: REGISTER_PAD });
    const truthRaster = rasterizeFineView(itemsOf(truthModel), bf, { allowExpand: true });
    const tw = warpFineRaster(truthRaster, trStep, W, H);
    const boxBase = projectVisibleOwnersWithFrame(model, CATALOG, bf, { allowExpand: false });
    // registration.owners 与 prepareContexts 的复现口径一致：warp 后的基准方盒 owners。
    const owners = new Int32Array(W * H).fill(-1);
    for (let y = 0; y < H; y += 1) {
      let sxF = trStep.sxBase + y * trStep.vx;
      let syF = trStep.syBase + y * trStep.vy;
      for (let x = 0; x < W; x += 1) {
        const sx = Math.floor(sxF);
        const sy = Math.floor(syF);
        if (sx >= 0 && sx < W && sy >= 0 && sy < H) owners[y * W + x] = boxBase.owners[sy * W + sx];
        sxF += trStep.ux;
        syF += trStep.uy;
      }
    }
    const mask = tw.mask;
    const rgba = new Uint8Array(W * H * 4);
    for (let i = 0; i < W * H; i += 1) {
      const on = mask[i] === 1;
      rgba[i * 4] = on ? 196 : 245;
      rgba[i * 4 + 1] = on ? 32 : 245;
      rgba[i * 4 + 2] = on ? 32 : 245;
      rgba[i * 4 + 3] = 255;
    }
    const sha = createHash('sha256').update(Buffer.from(rgba)).digest('hex');
    const photoId = `v${az}_${el}`;
    const frame = {
      photoId, kind: 'exterior', sha256: sha, az, el, roll: 0, rollLocked: true, w: W, h: H, rgba, mask, degraded: false,
    };
    const registration = {
      photoId, sha256: sha, kind: 'exterior', status: 'registered', w: W, h: H,
      pose: { az, el, roll: 0 }, transform: { ...TRANSFORM }, owners, ids: boxBase.ids.slice(),
    };
    contexts.push({ frame, registration });
  }
  if (photoMutation) photoMutation(contexts);

  const review = await runPartReview(model, { photos: [] }, { dir: '.', catalog: CATALOG, maxTrials: 0 });
  assert.equal(review.ok, true, `fixture fresh review 失败: ${JSON.stringify(review.errors)}`);
  return { model, contexts, review };
}

function rowOf(res, partId) {
  const row = res.rows.find((r) => r.partId === partId);
  assert.ok(row, `rows 缺少实例 ${partId}`);
  return row;
}

function assertEnvelope(res) {
  assert.equal(typeof res.ok, 'boolean');
  assert.ok(Array.isArray(res.errors));
  assert.ok(Array.isArray(res.rows));
  assert.equal(typeof res.truncated, 'boolean');
  assert.equal(res.identityAccepted, false);
  assert.equal(res.applied, 0);
  for (const row of res.rows) {
    assert.equal(typeof row.partId, 'string');
    assert.ok(['review-candidate', 'ambiguous', 'insufficient', 'keep'].includes(row.decision));
    assert.equal(typeof row.supportGroups, 'number');
    assert.ok(row.supportGroups >= 0 && Number.isInteger(row.supportGroups));
    assert.ok(Array.isArray(row.reasons));
    if (row.decision === 'review-candidate') {
      assert.equal(typeof row.candidate, 'string');
      assert.ok(row.candidate.length > 0);
    } else {
      assert.equal(row.candidate, null, '只有 review-candidate 才允许非 null candidate');
    }
  }
}

/* ───────────────────────── 1. 多视角成功正例 ───────────────────────── */

test('A1 真实多视角正例：草稿 3003 实为 3039 → target review-candidate 3039，其他实例 keep', async () => {
  const { model, contexts, review } = await makeScene({ draftPart: '3003', truthPart: '3039' });
  const res = recognizePartShapes(model, CATALOG, contexts, { review });
  assertEnvelope(res);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.identityAccepted, false);
  assert.equal(res.applied, 0);

  // 行与草稿实例一一对应（不混实例）。
  assert.equal(res.rows.length, model.parts.length);
  assert.deepEqual(res.rows.map((r) => r.partId).sort(), model.parts.map((p) => p.id).sort());

  const target = rowOf(res, 'target');
  assert.equal(target.decision, 'review-candidate', JSON.stringify(target.reasons));
  assert.equal(target.candidate, '3039');
  assert.ok(target.supportGroups >= 2, '多视角支持组数 ≥ 2');

  const base = rowOf(res, 'base');
  assert.equal(base.decision, 'keep', '未出错的实例保持 keep');
  assert.equal(base.candidate, null);

  // 支持组不去重重复帧：独立组数至少与支持组数一致。
  assert.ok(res.stats.independentGroups >= target.supportGroups);
});

test('A2 同底面另一个真实正例：草稿 3003 实为 3043 → review-candidate 3043', async () => {
  const { model, contexts, review } = await makeScene({ draftPart: '3003', truthPart: '3043' });
  const res = recognizePartShapes(model, CATALOG, contexts, { review });
  assertEnvelope(res);
  const target = rowOf(res, 'target');
  assert.equal(target.decision, 'review-candidate');
  assert.equal(target.candidate, '3043');
  assert.ok(target.supportGroups >= 2);
});

/* ───────────────────────── 2. 重复方向合并 ───────────────────────── */

test('A3 重复方向（同向 ≤20°）合并为 1 个独立组 → 不给 review-candidate', async () => {
  // 4 帧全部落在同一球面 ≤20° 方向组内（az 0..12，el 都 10）。
  const { model, contexts, review } = await makeScene({
    draftPart: '3003', truthPart: '3039',
    views: [[0, 10], [4, 10], [8, 10], [12, 10]],
  });
  const res = recognizePartShapes(model, CATALOG, contexts, { review });
  assertEnvelope(res);
  assert.equal(res.ok, true);
  assert.equal(res.stats.independentGroups, 1, '同向视角必须合并为 1 个独立视角组');
  assert.equal(res.rows.some((r) => r.decision === 'review-candidate'), false, '单独立方向不得给候选');
  assert.equal(rowOf(res, 'target').candidate, null);
  assert.ok(rowOf(res, 'target').reasons.includes('insufficient-independent-views') || rowOf(res, 'target').decision === 'keep');
});

/* ───────────────────────── 3. 同形异件 ───────────────────────── */

test('A4 同形异件（3003→3022 与近同轮廓 8442 不可区分）→ ambiguous，不声称唯一', async () => {
  const { model, contexts, review } = await makeScene({ draftPart: '3003', truthPart: '3022' });
  const res = recognizePartShapes(model, CATALOG, contexts, { review });
  assertEnvelope(res);
  const target = rowOf(res, 'target');
  assert.equal(target.decision, 'ambiguous', `期望 ambiguous，实际 ${target.decision}（${target.reasons.join(',')}）`);
  assert.equal(target.candidate, null);
  assert.ok(target.reasons.some((r) => /not-unique|tied/i.test(r)), `应说明不可区分：${target.reasons.join(',')}`);
  // 评价中至少两个候选同得支持组（近同轮廓）。
  const cands = Array.isArray(target.candidates) ? target.candidates : [];
  assert.ok(cands.length >= 2, 'ambiguous 必须附带候选排名证据');
  const top = cands.filter((c) => c.supportGroups === cands[0].supportGroups && c.regressGroups === 0);
  assert.ok(top.length >= 2, '至少两个候选同支持组，无法唯一');
});

/* ───────────────────────── 4. 预算截断 ───────────────────────── */

test('A5 预算截断：maxTrials 小 → truncated:true 且如实披露 trial 用量', async () => {
  const { model, contexts, review } = await makeScene({ draftPart: '3003', truthPart: '3039' });
  const res = recognizePartShapes(model, CATALOG, contexts, { review, maxTrials: 1 });
  assertEnvelope(res);
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true, '预算耗尽必须置 truncated:true');
  assert.ok(res.stats.trialsUsed <= 1, `trialsUsed ${res.stats.trialsUsed} 超过 maxTrials=1`);
  assert.ok(res.reasons.includes('trial-budget-truncated'));
  const target = rowOf(res, 'target');
  assert.ok(target.reasons.includes('trial-budget-exhausted'), JSON.stringify(target.reasons));
  // 截断仍然只能给通过证据的 review-candidate（若给了 3039），不能凭空造候选。
  if (target.decision === 'review-candidate') assert.equal(target.candidate, '3039');
});

test('A6 maxTrials 默认 24：stats.maxTrials 记录生效预算，预算够时 trialsUsed ≤ maxTrials', async () => {
  const { model, contexts, review } = await makeScene({ draftPart: '3003', truthPart: '3039' });
  const res = recognizePartShapes(model, CATALOG, contexts, { review });
  assert.equal(res.stats.maxTrials, 24);
  assert.ok(res.stats.trialsUsed <= 24);
  assert.equal(res.truncated, false, '预算足够时不应截断');
});

/* ───────────────────────── 5. 保护锁 ───────────────────────── */

test('A7 review 锁：被锁实例不输出候选，blocked 记录 target-locked', async () => {
  const { model, contexts, review } = await makeScene({ draftPart: '3003', truthPart: '3039' });
  const lockedReview = cloneDeep(review);
  const row = lockedReview.parts.find((p) => p.partId === 'target');
  row.locked = true;
  row.effectiveLocked = true;
  row.lockReason = 'manual-lock';
  const res = recognizePartShapes(model, CATALOG, contexts, { review: lockedReview });
  assertEnvelope(res);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  const target = rowOf(res, 'target');
  assert.equal(target.decision, 'keep');
  assert.equal(target.candidate, null);
  assert.ok(target.reasons.includes('locked') || target.locked === true);
  assert.ok(res.blocked.some((b) => b.code === 'target-locked' && b.partId === 'target'));
});

test('A8 模型 protectedPartIds 锁 & user-confirmed 观测锁均保护目标实例', async () => {
  const s1 = await makeScene({
    draftPart: '3003', truthPart: '3039',
    modelMutation: (m) => ({ ...m, protectedPartIds: ['target'] }),
  });
  const r1 = recognizePartShapes(s1.model, CATALOG, s1.contexts, { review: s1.review });
  assertEnvelope(r1);
  assert.equal(rowOf(r1, 'target').decision, 'keep');
  assert.equal(rowOf(r1, 'target').candidate, null);
  assert.ok(r1.blocked.some((b) => b.code === 'target-locked' && b.partId === 'target'));

  const s2 = await makeScene({ draftPart: '3003', truthPart: '3039' });
  const r2 = recognizePartShapes(s2.model, CATALOG, s2.contexts, {
    review: s2.review,
    observations: { lockedFacts: [{ authority: 'user-confirmed', key: 'kept-target', partIds: ['target'] }] },
  });
  assertEnvelope(r2);
  assert.equal(rowOf(r2, 'target').decision, 'keep');
  assert.equal(rowOf(r2, 'target').candidate, null);
  assert.ok(r2.blocked.some((b) => b.code === 'target-locked' && b.partId === 'target'));
});

test('A9 锁文件缺失即失败关闭（review 缺失 / 观测非法均 ok:false）', async () => {
  const { model, contexts, review } = await makeScene({ draftPart: '3003', truthPart: '3039' });
  const noReview = recognizePartShapes(model, CATALOG, contexts, {});
  assert.equal(noReview.ok, false, '缺少 review 必须失败关闭');
  assert.ok(noReview.errors.length > 0);

  const badObs = recognizePartShapes(model, CATALOG, contexts, { review, observations: 'nope' });
  assert.equal(badObs.ok, false);
  assert.ok(badObs.errors.some((e) => /observation/i.test(e.code)));
});

/* ───────────────────────── 6. 输入不变 / 确定性 / 紧凑 ───────────────────────── */

test('A10 输入深度冻结不变、结果逐字节确定、输出紧凑无缓冲/路径/帧', async () => {
  const { model, contexts, review } = await makeScene({ draftPart: '3003', truthPart: '3039' });
  const freeze = (v, seen = new Set()) => {
    if (!v || typeof v !== 'object' || seen.has(v)) return;
    seen.add(v);
    if (ArrayBuffer.isView(v)) return;
    for (const k of Object.keys(v)) freeze(v[k], seen);
    Object.freeze(v);
  };
  const maskBefore = contexts.map((c) => new Uint8Array(c.frame.mask));
  const ownersBefore = contexts.map((c) => new Int32Array(c.registration.owners));
  freeze(model); freeze(contexts); freeze(review);

  const r1 = recognizePartShapes(model, CATALOG, contexts, { review });
  const r2 = recognizePartShapes(model, CATALOG, contexts, { review });
  assert.equal(JSON.stringify(r1), JSON.stringify(r2), '连续调用必须逐字节一致');

  // 输入 TypedArray 未被改写。
  for (let i = 0; i < contexts.length; i += 1) {
    assert.deepEqual(Array.from(contexts[i].frame.mask), Array.from(maskBefore[i]));
    assert.deepEqual(Array.from(contexts[i].registration.owners), Array.from(ownersBefore[i]));
  }
  // 输出紧凑：没有原始帧/路径/缓冲。
  const text = JSON.stringify(r1);
  assert.ok(!/"(frame|frames|registration|contexts|mask|owners|rgba|buffer|paths?|dir|maskDir|truth|groundTruth)"/.test(text),
    '输出不得包含原始帧/路径/缓冲/真值键');
  assert.ok(!/[A-Za-z]:[\\/]/.test(text), '输出不得包含绝对路径');
  assert.equal(res1HasDenseBuffer(r1), false);
});

function res1HasDenseBuffer(value, depth = 0) {
  if (depth > 12 || value === null || typeof value !== 'object') return false;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return true;
  if (Array.isArray(value)) return value.some((v) => res1HasDenseBuffer(v, depth + 1));
  return Object.values(value).some((v) => res1HasDenseBuffer(v, depth + 1));
}

/* ───────────────────────── 7. 无误差 / 无证据 ───────────────────────── */

test('A11 无轮廓误差（草稿=真值）→ 全部 keep、noEvidence、ok:true、truncated:false', async () => {
  const { model, contexts, review } = await makeScene({ draftPart: '3003', truthPart: '3003' });
  const res = recognizePartShapes(model, CATALOG, contexts, { review });
  assertEnvelope(res);
  assert.equal(res.ok, true);
  assert.equal(res.truncated, false);
  assert.ok(res.rows.every((r) => r.decision === 'keep' && r.candidate === null));
  assert.equal(res.stats.noEvidence, true);
  assert.equal(res.stats.trialsUsed, 0);
});

/* ───────────────────────── 8. 输入校验 / 空弃权 ───────────────────────── */

test('A12 非法输入失败关闭（model/catalog/contexts/options 非形），ok:false 且 rows 为空', async () => {
  const { model, contexts, review } = await makeScene({ draftPart: '3003', truthPart: '3039' });
  const bad = [
    [null, CATALOG, contexts, { review }],
    [model, null, contexts, { review }],
    [model, CATALOG, 'nope', { review }],
    [model, CATALOG, contexts, { review, maxTrials: 0 }],
    [model, CATALOG, contexts, { review, maxTrials: -1 }],
    [model, CATALOG, contexts, { review, maxTrials: 1.5 }],
    [model, CATALOG, contexts, { review, maxCandidatesPerTarget: 0 }],
  ];
  for (const args of bad) {
    const res = recognizePartShapes(...args);
    assert.equal(res.ok, false, `expected ok:false for ${JSON.stringify(args.slice(3))}`);
    assert.ok(res.errors.length > 0);
    assert.deepEqual(res.rows, []);
    assert.equal(res.identityAccepted, false);
    assert.equal(res.applied, 0);
  }
});

test('A13 合法但无可用视角（contexts=[]）→ ok:true 且弃权（不虚报）', async () => {
  const { model, review } = await makeScene({ draftPart: '3003', truthPart: '3039' });
  const res = recognizePartShapes(model, CATALOG, [], { review });
  assertEnvelope(res);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.ok(res.rows.every((r) => r.decision === 'insufficient' && r.candidate === null));
  assert.ok(res.reasons.includes('no-usable-views'));
});

/* ───────────────────────── 9. 与既有口径一致 ───────────────────────── */

test('A14 单方向/不可用视角不形成多视角证据：所有视角同组 → 不给候选', async () => {
  const { model, contexts, review } = await makeScene({
    draftPart: '3003', truthPart: '3039',
    views: [[0, 10], [10, 10]],
  });
  const res = recognizePartShapes(model, CATALOG, contexts, { review });
  assertEnvelope(res);
  // 两帧视角夹角 10° ≤ 20° → 同一独立组。
  assert.equal(res.stats.independentGroups, 1);
  assert.notEqual(rowOf(res, 'target').decision, 'review-candidate');
});

test('A15 退化帧（degraded）不参与证据 → 降级帧剔除后不足两独立方向', async () => {
  const { model, contexts, review } = await makeScene({
    draftPart: '3003', truthPart: '3039',
    views: POSITIVE_VIEWS,
    photoMutation: (ctxs) => { ctxs[1].frame.degraded = true; ctxs[2].frame.degraded = true; ctxs[3].frame.degraded = true; },
  });
  const res = recognizePartShapes(model, CATALOG, contexts, { review });
  assertEnvelope(res);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.ok(res.stats.usableViews <= 1, '降级帧必须被剔除');
  assert.notEqual(rowOf(res, 'target').decision, 'review-candidate', '少于两独立方向不得给候选');
});

test('A16 输出只含可复核证据、无真值：result 文本不含 truth 同形标记', async () => {
  const { model, contexts, review } = await makeScene({ draftPart: '3003', truthPart: '3039' });
  const res = recognizePartShapes(model, CATALOG, contexts, { review });
  const text = JSON.stringify(res);
  assert.ok(!/groundTruth|ground_truth|\btruth\b/i.test(text));
  assert.equal(res.identityAccepted, false);
  assert.equal(res.applied, 0);
});
