/**
 * Phase 43 A — 候选消歧（`disambiguateParts`）与 `review-part-hypotheses --disambiguate`。
 *
 * 覆盖：
 *   P1  真实 LDraw 3005/3062b 方圆同盒正例：方盒排名不可分，精细证据以 3 个独立组支持圆件，
 *       消歧收窄为唯一 review-candidate（仍 identityAccepted:false / applied:0）。
 *   P2  干扰项交换顺序 / 确定性 / 输入不可变：结果不依赖候选输入次序或 ID 字典序。
 *   P3  同形基线单候选：方盒 indistinguishable-from-baseline，2+ 独立组精细支持才可收窄。
 *   N1  纯噪声微小总分差与同形同证据：不得宣称唯一，保留参考排序与精细数值。
 *   N2  重复方向 / 单方向 / group-verdict 语义不一致：回退并写明原因。
 *   N3  方盒或精细显著回退、裁切、方盒-精细冲突：保守降级、不确认身份。
 *   N4  物理搜索截断 / 精细截断：truncated 为真且不得唯一。
 *   N5  缺行 / 缺件（candidatesSkipped）/ 未知竞争者：缺失数据当 null 而非 0 分，回退原始排名。
 *   N6  精细不可用 / 接口缺失 / 空选：显式回退原因与空选清晰理由。
 *   N7  API options.disambiguate 非布尔失败关闭。
 *   C1  CLI 帮助含 --disambiguate；未开启（含 --fine-geometry）报告、字段、排名不变。
 *   C2  CLI --disambiguate 真正接通（并行 43C 缺失时显式诊断；就位时校验完整合同）；
 *       隐含 fineGeometry:true 但不隐含 adaptive；原 physical/ranking 口径不变、输入只读。
 *   C3  CLI --auto-targets --disambiguate 空选也给出清晰理由且只读（auto 兼容）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

import { compareFinePartEvidence } from '../src/core/photos/fine-part-evidence.js';
import { disambiguateParts, DISAMBIGUATE_THRESHOLDS } from '../src/core/photos/disambiguate-parts.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView } from '../src/core/photos/fine-part-raster.js';
import { rankPartHypotheses } from '../src/core/photos/part-hypothesis-evidence.js';
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import {
  createBaselineProjectionFrame,
  projectVisibleOwners,
  projectVisibleOwnersWithFrame,
} from '../src/core/repair/visibility.js';
import { REGISTER_PAD, buildWarpTransformStep } from '../src/core/photos/register-views.js';
import { reviewPartHypotheses, fineGeometryCandidateBudget } from '../src/core/repair/review-part-hypotheses.js';
import { createResolver, LDRAW_ROOTS } from '../src/ldraw/loader.mjs';
import { buildFixture } from '../tools/bench-corrections.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CATALOG = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};
const clone = (v) => JSON.parse(JSON.stringify(v));
const sha64 = (tag) => createHash('sha256').update(String(tag)).digest('hex');
const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const mkModel = (parts, name = 'phase43-fixture') => ({
  format: 'brickbuild', version: '0.2', meta: { name },
  parts,
  steps: parts.map((p, i) => ({ n: i + 1, title: `step ${i + 1}` })),
});
const mkPart = (id, p, at = [0, 0, 0], rot = 0, up = '+y') => ({
  id, part: p, color: 1, at, rot, up, step: 1,
});
const change = (partId, after) => ({ partId, after: clone(after) });

function assertRealDat(p) {
  const resolve = createResolver(LDRAW_ROOTS);
  assert.ok(resolve(`${p}.dat`), `缺真实 DAT: ${p}（LDRAW_ROOTS 中未解析到）`);
}

/** 与 phase42-fine-geometry.test.mjs 同构：照片 mask 来自真值精细三角面，owners 来自基线方盒投影。 */
function makeFineContextPair({
  baselineModel,
  truthModel,
  photoId,
  sha256 = null,
  az = 0,
  el = 0,
  transform = { scale: 0.85, dx: 8, dy: 8, roll: 0 },
  w = 96,
  h = 96,
}) {
  const bf = createBaselineProjectionFrame(baselineModel, CATALOG, { az, el, w, h, pad: REGISTER_PAD });
  const boxBase = projectVisibleOwnersWithFrame(baselineModel, CATALOG, bf, { allowExpand: false });
  const provider = createFineGeometryProvider(CATALOG);
  const truthItems = truthModel.parts
    .filter((p) => CATALOG.parts[p.part] && CATALOG.parts[p.part].occupies !== false)
    .map((p) => {
      const wg = provider.worldTrianglesFor(p);
      assert.ok(wg.triangles, `truth ${p.part} 缺 DAT`);
      return { id: p.id, triangles: wg.triangles };
    });
  const fineTruth = rasterizeFineView(truthItems, bf, { allowExpand: true });
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, transform);
  const mask = new Uint8Array(w * h);
  const owners = new Int32Array(w * h).fill(-1);
  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      const lx = sx - fineTruth.offX;
      const ly = sy - fineTruth.offY;
      if (lx >= 0 && lx < fineTruth.rw && ly >= 0 && ly < fineTruth.rh && fineTruth.mask[ly * fineTruth.rw + lx]) {
        mask[y * w + x] = 1;
      }
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) owners[y * w + x] = boxBase.owners[sy * w + sx];
      sxF += ux;
      syF += uy;
    }
  }
  const hash = sha256 || sha64(photoId);
  const frame = {
    photoId, kind: Math.abs(el) > 45 ? 'top' : 'exterior', sha256: hash,
    az, el, roll: 0, rollLocked: true, w, h, mask, degraded: false,
  };
  const registration = {
    photoId, sha256: hash, kind: frame.kind, w, h, status: 'registered',
    pose: { az, el, roll: 0 }, transform: { ...transform }, owners, ids: boxBase.ids.slice(),
  };
  return { frame, registration };
}

/* ───────────────────────── 合成精细证据辅助 ───────────────────────── */

const view = (group, verdict, delta, extra = {}) => ({
  photoId: `p-${group}`, group, verdict, delta,
  gained: verdict === 'support' ? Math.max(0, delta) : 0,
  lost: verdict === 'regression' ? Math.max(0, -delta) : 0,
  clipped: false,
  reasons: [],
  ...extra,
});

function rowFromViews(id, views, overrides = {}) {
  const groups = new Map();
  for (const v of views) {
    if (!groups.has(v.group)) groups.set(v.group, { reg: false, sup: false });
    const g = groups.get(v.group);
    if (v.verdict === 'regression') g.reg = true;
    if (v.verdict === 'support') g.sup = true;
  }
  let support = 0;
  let regress = 0;
  for (const g of groups.values()) {
    if (g.reg) regress += 1;
    else if (g.sup) support += 1;
  }
  const delta = views.reduce((sum, v) => sum + v.delta, 0);
  return { id, delta, support, regress, views, ...overrides };
}

function makeFine({
  rows, candidates = rows.length, evaluated = rows.length, independentViewGroups = 2,
  usableViews = 2, truncated = false, candidatesSkipped = [], ok = true, available = true, errors = [],
} = {}) {
  return {
    format: 'brickkit-fine-part-evidence/1', version: '1.0', ok, errors, warnings: [], available,
    rows,
    stats: {
      format: 'brickkit-fine-part-evidence/1', version: '1.0',
      candidates, candidatesEvaluated: evaluated, candidatesSkipped,
      truncated, truncatedCount: truncated ? Math.max(0, candidates - evaluated) : 0,
      contexts: usableViews, usableViews, unusableViews: 0, independentViewGroups,
      duplicateShaViews: 0, verdictCounts: {}, maxCandidates: 8,
    },
    limitations: [], identityAccepted: false, applied: 0,
  };
}

function makeRanking(ids, { decision = 'ambiguous', bestId = null, truncated = false, rows = null, reasons = ['no-unique-winner'] } = {}) {
  const built = rows || ids.map((id, i) => ({
    id, score: 100 - i, support: 0, regress: 0, verdict: 'inconclusive',
    reasons: ['identical-projection'], views: [],
  }));
  return {
    format: 'brickkit-part-hypothesis-evidence/1', version: '1.0', ok: true, errors: [], warnings: [],
    decision, bestId, ranked: built, reasons, identityAccepted: false, applied: 0, truncated,
    stats: { hypotheses: ids.length, hypothesesEvaluated: ids.length, truncated },
    limitations: [],
  };
}

const roundBoxModels = () => {
  for (const p of ['3005', '3062b', '3003']) assertRealDat(p);
  const base = mkModel([mkPart('a', '3005')]);
  const truth = mkModel([mkPart('a', '3062b')]);
  return {
    base,
    truth,
    distract: mkModel([mkPart('a', '3003')]),
    contexts: [0, 90, 180].map((az) => makeFineContextPair({
      baselineModel: base, truthModel: truth, photoId: `p43-${az}`, az,
    })),
  };
};

/* ───────────────────────── P1：真实 LDraw 方圆同盒正例 ───────────────────────── */

test('P1 真实 LDraw 3005/3062b 方圆同盒：方盒不可分，精细 3 独立组消歧为唯一参考候选', () => {
  const { base, truth, distract, contexts } = roundBoxModels();
  const hypotheses = [
    { id: 'H-round', changes: [change('a', truth.parts[0])] },
    { id: 'H-square', changes: [change('a', distract.parts[0])] },
  ];
  const fine = compareFinePartEvidence(base, CATALOG, contexts, hypotheses);
  const ranking = rankPartHypotheses(base, CATALOG, contexts, hypotheses);
  assert.equal(fine.ok, true, JSON.stringify(fine.errors));
  assert.equal(fine.available, true);
  assert.equal(fine.stats.independentViewGroups, 3);
  assert.equal(fine.rows.find((r) => r.id === 'H-round').support, 3);
  assert.equal(ranking.decision, 'ambiguous', '方盒几何同形，原排名必须弃权');
  assert.equal(ranking.bestId, null);

  const before = JSON.stringify({ ranking, fine, hypotheses, base });
  const dis = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, fine);
  const after = JSON.stringify({ ranking, fine, hypotheses, base });
  assert.equal(before, after, '输入不得被修改');

  assert.equal(dis.ok, true);
  assert.equal(dis.decision, 'review-candidate');
  assert.equal(dis.bestId, 'H-round');
  assert.equal(dis.usedFine, true);
  assert.equal(dis.truncated, false);
  assert.equal(dis.identityAccepted, false);
  assert.equal(dis.applied, 0);
  assert.equal(dis.ranked.length, hypotheses.length);
  assert.deepEqual(dis.ranked.map((r) => r.id).sort(), ['H-round', 'H-square']);
  const top = dis.ranked[0];
  assert.equal(top.id, 'H-round');
  assert.equal(top.rank, 1);
  assert.equal(top.baseRank, 1);
  assert.equal(top.support, 3);
  assert.equal(top.regress, 0);
  assert.ok(top.delta > 0);
  assert.ok(top.reasons.includes('fine-dominant'));
  const fineRound = fine.rows.find((r) => r.id === 'H-round');
  assert.equal(top.delta, fineRound.delta, 'ranked 保留精细原始数值可核对');
  const other = dis.ranked.find((r) => r.id === 'H-square');
  assert.equal(other.support, 0);
  assert.equal(other.regress, 3);
  assert.ok(other.delta < 0);
  assert.ok(dis.reasons.some((r) => /resolved-by-fine|fine-discriminative/.test(r)));
  assert.equal(dis.ranked.length, new Set(dis.ranked.map((r) => r.rank)).size, 'rank 必须唯一覆盖全部候选');
});

test('P2 干扰项交换顺序与确定性：不依赖输入/ID 次序，原 ranking/fine 口径保留', () => {
  const { base, truth, distract, contexts } = roundBoxModels();
  const hsA = [
    { id: 'H-round', changes: [change('a', truth.parts[0])] },
    { id: 'H-square', changes: [change('a', distract.parts[0])] },
  ];
  const hsB = [hsA[1], hsA[0]];
  const fineA = compareFinePartEvidence(base, CATALOG, contexts, hsA);
  const fineB = compareFinePartEvidence(base, CATALOG, contexts, hsB);
  const rankA = rankPartHypotheses(base, CATALOG, contexts, hsA);
  const rankB = rankPartHypotheses(base, CATALOG, contexts, hsB);
  const disA = disambiguateParts(base, CATALOG, contexts, hsA, rankA, fineA);
  const disB = disambiguateParts(base, CATALOG, contexts, hsB, rankB, fineB);
  assert.equal(disA.decision, 'review-candidate');
  assert.equal(disB.decision, 'review-candidate');
  assert.equal(disA.bestId, 'H-round');
  assert.equal(disB.bestId, 'H-round');
  assert.deepEqual(disA, disB, '候选输入次序不得影响消歧结果');

  // 同形同证据但 ID 字典序相反：不得因 ID 稳定排序宣称唯一。
  const ids = ['a-first', 'z-second'];
  const ranking = makeRanking(ids, { rows: [
    { id: 'a-first', score: 0, support: 0, regress: 0, verdict: 'inconclusive', reasons: ['identical-projection'], views: [] },
    { id: 'z-second', score: 0, support: 0, regress: 0, verdict: 'inconclusive', reasons: ['identical-projection'], views: [] },
  ] });
  const identicalViews = [view(1, 'support', 120), view(2, 'support', 120)];
  const fine = makeFine({
    rows: [rowFromViews('a-first', identicalViews), rowFromViews('z-second', clone(identicalViews))],
  });
  const dis = disambiguateParts(base, CATALOG, contexts, hsA.map((h, i) => ({ ...h, id: ids[i] })), ranking, fine);
  assert.equal(dis.usedFine, true);
  assert.equal(dis.decision, 'ambiguous', '同形同证据/无噪声余量不得唯一');
  assert.equal(dis.bestId, null);
  assert.equal(dis.ranked.length, 2);
  assert.deepEqual(dis.ranked.map((r) => r.id).sort(), [...ids].sort());
});

/* ───────────────────────── P3：同形基线单候选 ───────────────────────── */

test('P3 同形基线单候选：方盒 indistinguishable，2+ 独立组精细支持才可收窄', () => {
  const { base, truth, contexts } = roundBoxModels();
  const hypotheses = [{ id: 'ONLY', changes: [change('a', truth.parts[0])] }];
  const fine = compareFinePartEvidence(base, CATALOG, contexts, hypotheses);
  const ranking = rankPartHypotheses(base, CATALOG, contexts, hypotheses);
  assert.equal(ranking.decision, 'ambiguous');
  assert.ok(ranking.reasons.includes('indistinguishable-from-baseline'));
  const dis = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, fine);
  assert.equal(dis.ok, true);
  assert.equal(dis.decision, 'review-candidate');
  assert.equal(dis.bestId, 'ONLY');
  assert.equal(dis.usedFine, true);
  assert.equal(dis.ranked[0].support, 3);
  assert.equal(dis.ranked[0].regress, 0);
  assert.equal(dis.identityAccepted, false);
  assert.equal(dis.applied, 0);

  // 只有 1 个独立支持组时不可收窄。
  const oneGroup = makeFine({
    rows: [rowFromViews('ONLY', [view(1, 'support', 120)])],
    independentViewGroups: 1, usableViews: 1,
  });
  const single = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, oneGroup);
  assert.equal(single.usedFine, false, '单方向精细证据必须回退');
  assert.equal(single.decision, 'ambiguous');
  assert.equal(single.bestId, null);
  assert.ok(single.reasons.includes('fine-insufficient-independent-groups'));
  assert.equal(single.ranked[0].delta, null, '缺失/未采用的精细数值必须是 null 而非 0');
});

/* ───────────────────────── N1：纯噪声最小差 / 同形同证据 ───────────────────────── */

test('N1 纯噪声微小总分差与同形同证据：不得宣称唯一，保留参考排序与精细数值', () => {
  const { base, contexts } = roundBoxModels();
  const hypotheses = [{ id: 'A', changes: [change('a', mkPart('a', '3062b'))] }, { id: 'B', changes: [change('a', mkPart('a', '3005'))] }];
  const ranking = makeRanking(['A', 'B']);
  // 两者都只有 1px 的逐组/总分差：小于噪声余量，不能解并列。
  const fine = makeFine({
    rows: [
      rowFromViews('A', [view(1, 'support', 100), view(2, 'support', 100)]),
      rowFromViews('B', [view(1, 'support', 99), view(2, 'support', 99)]),
    ],
    independentViewGroups: 2, usableViews: 2,
  });
  assert.ok(DISAMBIGUATE_THRESHOLDS.minGroupDeltaMargin > 1);
  const dis = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, fine);
  assert.equal(dis.ok, true);
  assert.equal(dis.usedFine, true);
  assert.equal(dis.decision, 'ambiguous');
  assert.equal(dis.bestId, null);
  assert.equal(dis.ranked.length, 2);
  assert.equal(dis.ranked.find((r) => r.id === 'A').delta, 200);
  assert.equal(dis.ranked.find((r) => r.id === 'B').delta, 198);
  assert.ok(dis.reasons.some((r) => /no-discriminative-margin|no-unique-fine-dominator/.test(r)));

  // 干扰双方在不同独立组各有支持：冲突证据同样不得唯一。
  const conflicting = makeFine({
    rows: [
      rowFromViews('A', [view(1, 'support', 300), view(2, 'neutral', 0)]),
      rowFromViews('B', [view(1, 'neutral', 0), view(2, 'support', 300)]),
    ],
    independentViewGroups: 2, usableViews: 2,
  });
  const conflict = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, conflicting);
  assert.equal(conflict.decision, 'ambiguous');
  assert.equal(conflict.bestId, null);
  assert.equal(conflict.usedFine, true);
});

/* ───────────────────────── N2：重复方向 / 语义不一致 ───────────────────────── */

test('N2 重复方向/单方向/group-verdict 语义不一致：回退原始排名并写明原因', () => {
  const { base, contexts } = roundBoxModels();
  const hypotheses = [{ id: 'A', changes: [change('a', mkPart('a', '3062b'))] }, { id: 'B', changes: [change('a', mkPart('a', '3005'))] }];
  const ranking = makeRanking(['A', 'B']);

  // 重复帧同组：两个 support 视角仍只算 1 个独立组。
  const dupFine = makeFine({
    rows: [
      rowFromViews('A', [view(1, 'support', 120), view(1, 'support', 120)]),
      rowFromViews('B', [view(1, 'neutral', 0), view(1, 'neutral', 0)]),
    ],
    independentViewGroups: 1, usableViews: 2,
  });
  const dup = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, dupFine);
  assert.equal(dup.usedFine, false);
  assert.equal(dup.decision, 'ambiguous');
  assert.equal(dup.bestId, null);
  assert.ok(dup.reasons.includes('fine-insufficient-independent-groups'));

  // row.support=2 但逐视角都在同一组 → 语义不一致，fallback。
  const badSemantics = makeFine({
    rows: [
      rowFromViews('A', [view(1, 'support', 120), view(1, 'support', 120)], { support: 2 }),
      rowFromViews('B', [view(1, 'neutral', 0), view(2, 'neutral', 0)]),
    ],
    independentViewGroups: 2, usableViews: 2,
  });
  const bad = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, badSemantics);
  assert.equal(bad.usedFine, false);
  assert.ok(bad.reasons.includes('fine-view-semantics-mismatch'));
  assert.equal(bad.ranked.every((r) => r.delta === null && r.support === null && r.regress === null), true);

  // 缺 group 的视图不合法。
  const badView = makeFine({
    rows: [
      { id: 'A', delta: 120, support: 1, regress: 0, views: [{ verdict: 'support', delta: 120 }] },
      rowFromViews('B', [view(1, 'neutral', 0), view(2, 'neutral', 0)]),
    ],
    independentViewGroups: 2, usableViews: 2,
  });
  const bad2 = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, badView);
  assert.equal(bad2.usedFine, false);
  assert.ok(bad2.reasons.includes('fine-view-malformed'));
});

/* ───────────────────────── N3：回退 / 裁切 / 冲突 ───────────────────────── */

test('N3 方盒或精细显著回退、裁切与冲突：保守降级且不确认身份', () => {
  const { base, contexts } = roundBoxModels();
  const hypotheses = [{ id: 'A', changes: [change('a', mkPart('a', '3062b'))] }, { id: 'B', changes: [change('a', mkPart('a', '3003'))] }];

  // 方盒认为 A 唯一（review-candidate），但精细显示 A 显著回退 → 冲突降级。
  const baseReview = makeRanking(['A', 'B'], {
    decision: 'review-candidate', bestId: 'A',
    rows: [
      { id: 'A', score: 1e9, support: 2, regress: 0, verdict: 'improved', reasons: ['unique-review-candidate'], views: [] },
      { id: 'B', score: 0, support: 0, regress: 0, verdict: 'inconclusive', reasons: ['identical-projection'], views: [] },
    ],
    reasons: ['unique-review-candidate'],
  });
  const regressFine = makeFine({
    rows: [
      rowFromViews('A', [view(1, 'regression', -80), view(2, 'support', 50)]),
      rowFromViews('B', [view(1, 'neutral', 0), view(2, 'neutral', 0)]),
    ],
    independentViewGroups: 2, usableViews: 2,
  });
  const conflict = disambiguateParts(base, CATALOG, contexts, hypotheses, baseReview, regressFine);
  assert.equal(conflict.usedFine, true);
  assert.equal(conflict.decision, 'ambiguous');
  assert.equal(conflict.bestId, null);
  assert.ok(conflict.reasons.includes('box-fine-conflict'));
  assert.ok(conflict.reasons.includes('base-winner-disqualified'));
  assert.ok(conflict.reasons.includes('fine-regress'));
  assert.equal(conflict.identityAccepted, false);
  assert.equal(conflict.applied, 0);
  assert.equal(conflict.ranked[0].id, 'B', '无回归的候选在参考排序中优先');
  assert.ok(conflict.ranked.find((r) => r.id === 'A').reasons.includes('fine-regress'));

  // 裁切：即使 support 数值看似高，也不能作为唯一胜者。
  const clipFine = makeFine({
    rows: [
      rowFromViews('A', [view(1, 'support', 300, { clipped: true }), view(2, 'support', 300)]),
      rowFromViews('B', [view(1, 'neutral', 0), view(2, 'neutral', 0)]),
    ],
    independentViewGroups: 2, usableViews: 2,
  });
  const clipped = disambiguateParts(base, CATALOG, contexts, hypotheses, makeRanking(['A', 'B']), clipFine);
  assert.equal(clipped.decision, 'ambiguous');
  assert.equal(clipped.bestId, null);
  assert.ok(clipped.usedFine, '裁切属于可用精细证据里的保守降级，不是静默当 0 分');
  assert.ok(clipped.reasons.includes('fine-clipped-candidate'));

  // 方盒 keep（全回退）但精细支持某候选：冲突不得升级。
  const keepRanking = makeRanking(['A', 'B'], {
    decision: 'keep', bestId: null,
    rows: [
      { id: 'A', score: -1e9, support: 0, regress: 2, verdict: 'regressed', reasons: ['view-regression'], views: [] },
      { id: 'B', score: -1e9, support: 0, regress: 2, verdict: 'regressed', reasons: ['view-regression'], views: [] },
    ],
    reasons: ['all-hypotheses-regressed'],
  });
  const goodFine = makeFine({
    rows: [
      rowFromViews('A', [view(1, 'support', 200), view(2, 'support', 200)]),
      rowFromViews('B', [view(1, 'regression', -100), view(2, 'neutral', 0)]),
    ],
    independentViewGroups: 2, usableViews: 2,
  });
  const keepConflict = disambiguateParts(base, CATALOG, contexts, hypotheses, keepRanking, goodFine);
  assert.equal(keepConflict.decision, 'ambiguous');
  assert.equal(keepConflict.bestId, null);
  assert.ok(keepConflict.reasons.includes('box-fine-conflict'));
});

/* ───────────────────────── N4：截断 ───────────────────────── */

test('N4 物理搜索截断与精细截断：不得唯一、truncated 为真并显式回退', () => {
  const { base, truth, contexts } = roundBoxModels();
  const hypotheses = [{ id: 'ONLY', changes: [change('a', truth.parts[0])] }];
  const fine = compareFinePartEvidence(base, CATALOG, contexts, hypotheses);
  const ranking = rankPartHypotheses(base, CATALOG, contexts, hypotheses);

  // 物理搜索截断：即使精细证据强，也不能声称唯一。
  const truncatedRanking = { ...ranking, truncated: true, decision: 'ambiguous', bestId: null, reasons: ['truncated-pruning'] };
  const disBase = disambiguateParts(base, CATALOG, contexts, hypotheses, truncatedRanking, fine);
  assert.equal(disBase.usedFine, false);
  assert.equal(disBase.decision, 'ambiguous');
  assert.equal(disBase.bestId, null);
  assert.equal(disBase.truncated, true);
  assert.ok(disBase.reasons.includes('base-ranking-truncated'));
  assert.ok(disBase.reasons.includes('fallback-base-ranking'));
  assert.equal(disBase.ranked[0].delta, null);

  // 精细自身截断：同样回退且 truncated 为真。
  const truncatedFine = makeFine({
    rows: [rowFromViews('ONLY', [view(1, 'support', 100), view(2, 'support', 100)])],
    independentViewGroups: 2, usableViews: 2, truncated: true,
  });
  const disFine = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, truncatedFine);
  assert.equal(disFine.usedFine, false);
  assert.equal(disFine.truncated, true);
  assert.equal(disFine.decision, 'ambiguous');
  assert.equal(disFine.bestId, null);
  assert.ok(disFine.reasons.includes('fine-truncated'));

  // 顶层 truncated 与行级 skipped 同样拒绝采用。
  const topTruncatedFine = {
    ...makeFine({
      rows: [rowFromViews('ONLY', [view(1, 'support', 100), view(2, 'support', 100)])],
      independentViewGroups: 2, usableViews: 2,
    }),
    truncated: true,
  };
  const disTop = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, topTruncatedFine);
  assert.equal(disTop.usedFine, false);
  assert.equal(disTop.truncated, true);
  assert.ok(disTop.reasons.includes('fine-truncated'));
  const rowSkippedFine = makeFine({
    rows: [{ ...rowFromViews('ONLY', [view(1, 'support', 100), view(2, 'support', 100)]), skipped: true }],
    independentViewGroups: 2, usableViews: 2,
  });
  const disRowSkip = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, rowSkippedFine);
  assert.equal(disRowSkip.usedFine, false);
  assert.ok(disRowSkip.reasons.includes('fine-candidates-skipped'));
});

/* ───────────────────────── N5：缺行 / 缺件 / 未知竞争者 ───────────────────────── */

test('N5 缺行/缺件/未知竞争者：缺失数据当 null 而非 0 分，回退仍覆盖全部候选 ID', () => {
  const { base, contexts } = roundBoxModels();
  const hypotheses = [{ id: 'A', changes: [change('a', mkPart('a', '3062b'))] }, { id: 'B', changes: [change('a', mkPart('a', '3005'))] }];
  const ranking = makeRanking(['A', 'B']);
  const twoRows = () => [
    rowFromViews('A', [view(1, 'support', 200), view(2, 'support', 200)]),
    rowFromViews('B', [view(1, 'neutral', 0), view(2, 'neutral', 0)]),
  ];

  // 缺行：rows 只有 A，stats 仍报 candidates=2。
  const missingRow = makeFine({ rows: [twoRows()[0]], candidates: 2, evaluated: 1, independentViewGroups: 2 });
  const disMissing = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, missingRow);
  assert.equal(disMissing.usedFine, false);
  assert.equal(disMissing.decision, 'ambiguous');
  assert.equal(disMissing.ranked.length, 2, '回退仍覆盖全部原候选 ID');
  assert.deepEqual(disMissing.ranked.map((r) => r.id).sort(), ['A', 'B']);
  assert.ok(disMissing.reasons.includes('fine-incomplete'));
  assert.ok(disMissing.ranked.every((r) => r.delta === null && r.support === null && r.regress === null));

  // 缺件：candidatesSkipped 非空（缺 DAT/几何），绝不能当 0 分。
  const skipped = makeFine({
    rows: [twoRows()[0]], candidates: 2, evaluated: 1,
    candidatesSkipped: [{ id: 'B', reason: 'missing-dat', partId: 'a' }],
  });
  const disSkipped = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, skipped);
  assert.equal(disSkipped.usedFine, false);
  assert.ok(disSkipped.reasons.includes('fine-candidates-skipped'));
  assert.ok(disSkipped.ranked.every((r) => r.delta === null));

  // 未知竞争者：额外行不在物理候选集合中。
  const unknown = makeFine({ rows: [...twoRows(), rowFromViews('ZZ', [view(1, 'support', 999), view(2, 'support', 999)])] });
  const disUnknown = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, unknown);
  assert.equal(disUnknown.usedFine, false);
  assert.ok(disUnknown.reasons.includes('fine-unknown-candidate'));
  assert.equal(disUnknown.ranked.length, 2);
});

/* ───────────────────────── N6：精细不可用 / 空选 ───────────────────────── */

test('N6 精细不可用/接口缺失/空选：显式回退原因与空选清晰理由', () => {
  const { base, contexts } = roundBoxModels();
  const hypotheses = [{ id: 'A', changes: [change('a', mkPart('a', '3062b'))] }, { id: 'B', changes: [change('a', mkPart('a', '3005'))] }];
  const ranking = makeRanking(['A', 'B']);

  const missing = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, null);
  assert.equal(missing.ok, true);
  assert.equal(missing.usedFine, false);
  assert.equal(missing.decision, 'ambiguous');
  assert.equal(missing.bestId, null);
  assert.ok(missing.reasons.includes('fine-missing'));
  assert.ok(missing.reasons.includes('fallback-base-ranking'));
  assert.equal(missing.ranked.every((r) => r.delta === null && r.support === null && r.regress === null), true);

  const unavailable = disambiguateParts(base, CATALOG, contexts, hypotheses, ranking, {
    ok: false, available: false, errors: [{ code: 'fine-geometry-unavailable', msg: 'x' }], warnings: [],
    rows: [], stats: {}, limitations: [], identityAccepted: false, applied: 0,
  });
  assert.equal(unavailable.usedFine, false);
  assert.ok(unavailable.reasons.includes('fine-unavailable'));
  assert.ok(unavailable.reasons.includes('fallback-base-ranking'));

  // 空选：明确理由、无候选、无身份确认。
  const emptyRanking = makeRanking([], { decision: 'insufficient', bestId: null, rows: [], reasons: ['no-hypotheses'] });
  const empty = disambiguateParts(base, CATALOG, contexts, [], emptyRanking, null, { reasons: ['no-auto-targets'] });
  assert.equal(empty.ok, true);
  assert.equal(empty.decision, 'insufficient');
  assert.equal(empty.bestId, null);
  assert.deepEqual(empty.ranked, []);
  assert.equal(empty.usedFine, false);
  assert.equal(empty.truncated, false);
  assert.ok(empty.reasons.includes('no-hypotheses'));
  assert.ok(empty.reasons.includes('no-auto-targets'));
  assert.equal(empty.identityAccepted, false);
  assert.equal(empty.applied, 0);
});

/* ───────────────────────── N7：API options 校验 ───────────────────────── */

test('N7 reviewPartHypotheses options.disambiguate 非布尔值失败关闭', async () => {
  const model = mkModel([mkPart('a', '3005')]);
  const res = await reviewPartHypotheses(model, { photos: [] }, CATALOG, {
    dir: 'unused-dir', modelSha256: 'a'.repeat(64), partIds: ['a'],
    disambiguate: 'yes', maxTrials: 24, maxRetakes: 3,
  });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.code === 'disambiguate-invalid' && e.stage === 'options'));
  assert.equal(res.applied, 0);
  assert.equal(res.identityAccepted, false);
  assert.equal('disambiguation' in res, false, 'options 校验失败时不得伪造 disambiguation');

  // disambiguate 隐含 fineGeometry，但不隐含 adaptive：预算扩展仍需显式 adaptive。
  const tiny = mkModel([mkPart('a', '3005'), mkPart('b', '3001'), mkPart('c', '3003')]);
  const contexts = [0, 90, 180].map((az) => ({ frame: { az }, registration: { az } }));
  const hyps = Array.from({ length: 12 }, (_, i) => ({ id: `H${i}`, changes: [] }));
  assert.equal(fineGeometryCandidateBudget(tiny, contexts, hyps, { disambiguate: true }), 8);
  assert.equal(fineGeometryCandidateBudget(tiny, contexts, hyps, { adaptive: true }), 8);
  assert.equal(fineGeometryCandidateBudget(tiny, contexts, hyps, { adaptive: true, disambiguate: true }), 12);
});

/* ───────────────────────── CLI 夹具辅助（真实 buildFixture） ───────────────────────── */

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase43-'));
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');

function fileList(dir) {
  const rows = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      rows.push(path.relative(dir, full));
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return rows.sort();
}

async function writeFixture(tmp, { kind = 'single', shift = 1, stripModules = false } = {}) {
  const model = buildFixture(kind, shift);
  if (stripModules) delete model.modules;
  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(tmp, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const size = 224;
  const manifest = [];
  for (const viewSpec of [{ id: 'front', az: 0 }, { id: 'right', az: 90 }, { id: 'back', az: 180 }, { id: 'left', az: 270 }]) {
    const raster = projectVisibleOwners(model, CATALOG, { az: viewSpec.az, el: 0, w: size, h: size, pad: 0.08 });
    assert.ok(raster.ids.length > 0);
    const rawPhoto = Buffer.alloc(size * size * 4);
    const rawMask = Buffer.alloc(size * size * 4);
    for (let i = 0; i < raster.mask.length; i += 1) {
      const on = raster.mask[i] === 1;
      rawPhoto[i * 4] = on ? 190 : 245;
      rawPhoto[i * 4 + 1] = on ? 40 : 245;
      rawPhoto[i * 4 + 2] = on ? 40 : 245;
      rawPhoto[i * 4 + 3] = 255;
      const maskValue = on ? 255 : 0;
      rawMask[i * 4] = maskValue;
      rawMask[i * 4 + 1] = maskValue;
      rawMask[i * 4 + 2] = maskValue;
      rawMask[i * 4 + 3] = 255;
    }
    const photo = await sharp(rawPhoto, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    const mask = await sharp(rawMask, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    const photoFile = `${viewSpec.id}.png`;
    fs.writeFileSync(path.join(photosDir, photoFile), photo);
    fs.writeFileSync(path.join(masksDir, photoFile), mask);
    manifest.push({
      id: viewSpec.id, file: photoFile, kind: 'exterior', azimuth: viewSpec.az, elevation: 0,
      width: size, height: size, sha256: sha256Hex(photo),
      foregroundMask: {
        file: path.join(masksDir, photoFile), photoSha256: sha256Hex(photo),
        sha256: sha256Hex(mask), method: 'synthetic projection', reviewed: true,
      },
    });
  }
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, model);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    modelFile, photosFile, photosDir, masksDir, model,
    cli: ['review-part-hypotheses', modelFile, '--photos', photosFile, '--dir', photosDir, '--mask-dir', masksDir],
  };
}

/* ───────────────────────── C1：帮助与旧行为不变 ───────────────────────── */

test('C1 CLI 帮助含 --disambiguate；未开启（含 --fine-geometry）报告/字段/排名不变', async () => {
  const help = runCli(['review-part-hypotheses', '--help', '--pretty']);
  assert.equal(help.status, 0, help.stdout || help.stderr);
  assert.match(help.json?.usage, /--disambiguate/);
  assert.match(help.json?.args?.['--disambiguate'], /disambiguation/);
  assert.match(help.json?.args?.['--disambiguate'], /不隐含 adaptive/);
  assert.equal(help.json?.exitCodes?.[2], '用法错误（缺参数、参数无值或格式错误）');

  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { kind: 'group', shift: 1, stripModules: true });
    const before = fs.readFileSync(fx.modelFile);
    const plain = runCli([...fx.cli, '--part-id', 't2', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    assert.equal(plain.status, 0, plain.stdout || plain.stderr);
    assert.equal(plain.json?.ok, true);
    assert.equal('disambiguation' in plain.json, false, '未开启 --disambiguate 时不得出现 disambiguation');
    assert.equal(plain.json.stats.inputs.disambiguate, undefined);
    assert.equal(plain.json.stats.stages.disambiguation, undefined);
    assert.ok(!plain.json.limitations.some((s) => /候选消歧/.test(s)));
    assert.equal('fineGeometry' in plain.json, false);

    const withFine = runCli([...fx.cli, '--part-id', 't2', '--fine-geometry', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    assert.equal(withFine.status, 0, withFine.stdout || withFine.stderr);
    assert.equal(withFine.json?.ok, true);
    assert.equal(withFine.json.stats.inputs.fineGeometry, true);
    assert.equal(withFine.json.stats.inputs.disambiguate, undefined);
    assert.equal('disambiguation' in withFine.json, false, '只开 --fine-geometry 不得出现 disambiguation');
    assert.ok('fineGeometry' in withFine.json);
    assert.deepEqual(withFine.json.physical, plain.json.physical, '只开 --fine-geometry 不得改写物理候选');
    assert.deepEqual(withFine.json.ranking, plain.json.ranking, '只开 --fine-geometry 不得改写原排名');
    assert.deepEqual(withFine.json.retakes, plain.json.retakes);
    assert.deepEqual(fs.readFileSync(fx.modelFile), before);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ───────────────────────── C2：CLI 新开关接通 ───────────────────────── */

test('C2 CLI --disambiguate 接通：并行 43C 缺失显式诊断；隐含 fineGeometry 不隐含 adaptive；原口径不变', async () => {
  const plannerPath = path.join(ROOT, 'src/core/photos/plan-disambiguation-retakes.js');
  const hasPlanner = fs.existsSync(plannerPath);
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { kind: 'single', shift: 1 });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const baseArgs = [...fx.cli, '--part-id', 'target', '--alternatives', '3022', '--max-trials', '24', '--max-retakes', '3', '--pretty'];
    const plain = runCli(baseArgs);
    assert.equal(plain.status, 0, plain.stdout || plain.stderr);
    assert.equal(plain.json?.ok, true);

    const res = runCli([...baseArgs.slice(0, -1), '--disambiguate', '--pretty']);
    // 显式布尔开关：必须进入 API 且被报告承认（即使后面并行依赖缺失）。
    assert.equal(res.json?.stats?.inputs?.disambiguate, true);
    assert.equal(res.json?.stats?.inputs?.fineGeometry, true, '--disambiguate 隐含 fineGeometry:true');
    assert.equal(res.json?.stats?.inputs?.adaptive, undefined, '--disambiguate 不得隐含 adaptive');
    assert.equal(res.json?.stats?.stages?.physical?.adaptiveRequested, undefined);
    assert.ok(isRecord(res.json?.fineGeometry), '--disambiguate 必须产出 fineGeometry 原始证据');
    assert.ok(isRecord(res.json?.disambiguation), '--disambiguate 必须产出 report.disambiguation');
    const dis = res.json.disambiguation;
    assert.equal(dis.ok, true);
    assert.equal(typeof dis.decision, 'string');
    assert.equal(dis.identityAccepted, false);
    assert.equal(dis.applied, 0);
    assert.equal(dis.usedFine, true, '真实夹具上精细证据完整，应被实际采用或如实?');
    assert.equal(dis.truncated, false);
    assert.ok(Array.isArray(dis.ranked));
    const physicalIds = res.json.physical.hypotheses.map((h) => h.id).sort();
    assert.deepEqual(dis.ranked.map((r) => r.id).sort(), physicalIds, '消歧 ranked 必须覆盖全部物理候选 ID');
    assert.equal(new Set(dis.ranked.map((r) => r.rank)).size, dis.ranked.length);
    for (const row of dis.ranked) {
      assert.ok(Number.isInteger(row.baseRank) && row.baseRank >= 1);
      assert.ok(Number.isInteger(row.rank) && row.rank >= 1);
      assert.ok(row.delta === null || Number.isFinite(row.delta));
      assert.ok(row.support === null || Number.isInteger(row.support));
      assert.ok(row.regress === null || Number.isInteger(row.regress));
      assert.ok(Array.isArray(row.reasons));
    }
    assert.equal((dis.decision === 'review-candidate'), (dis.bestId !== null), 'bestId 仅在唯一 review-candidate 时有值');
    if (dis.bestId !== null) assert.ok(physicalIds.includes(dis.bestId));
    assert.ok(!res.stdout.includes(tmp), '报告不得泄漏临时绝对路径');
    assert.equal(res.json.applied, 0);
    assert.equal(res.json.identityAccepted, false);

    if (!hasPlanner) {
      assert.equal(res.status, 1, res.stdout || res.stderr);
      assert.equal(res.json.ok, false);
      assert.ok(res.json.errors.some((e) => e.code === 'plan-disambiguation-retakes-unavailable'),
        '并行 43C 未就位时必须显式诊断，不能静默回退旧规划');
    } else {
      assert.equal(res.status, 0, res.stdout || res.stderr);
      assert.equal(res.json.ok, true, JSON.stringify(res.json.errors));
      assert.equal(res.json.retakes.summary.decision, dis.decision, 'summary.decision 必须匹配 disambiguation.decision');
      assert.ok(Array.isArray(res.json.retakes.suggestions));
      assert.ok(res.json.retakes.suggestions.length <= 3);
      assert.ok(isRecord(res.json.retakes.budget));
    }
    // 无论 43C 是否就位，原物理候选与原始方盒排名口径保持不变。
    assert.deepEqual(res.json.physical, plain.json.physical);
    assert.deepEqual(res.json.ranking, plain.json.ranking);
    if (!hasPlanner) assert.deepEqual(res.json.retakes.suggestions, []);
    assert.deepEqual(fs.readFileSync(fx.modelFile), modelBefore);
    assert.deepEqual(fs.readFileSync(fx.photosFile), photosBefore);
    assert.deepEqual(fileList(tmp), filesBefore, '本命令不得写回或持久化中间报告');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ───────────────────────── C3：自动目标 + 消歧空选 ───────────────────────── */

test('C3 CLI --auto-targets --disambiguate：空选也给清晰理由且只读', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { kind: 'group', shift: 1, stripModules: true });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const res = runCli([...fx.cli, '--auto-targets', '--disambiguate', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    assert.equal(res.json?.stats?.inputs?.autoTargets, true);
    assert.equal(res.json?.stats?.inputs?.disambiguate, true);
    assert.equal(res.json?.stats?.inputs?.fineGeometry, true);
    assert.equal(res.json?.stats?.inputs?.adaptive, undefined);
    assert.ok(isRecord(res.json?.disambiguation));
    assert.equal(res.json.disambiguation.ok, true);
    assert.equal(res.json.disambiguation.identityAccepted, false);
    assert.equal(res.json.disambiguation.applied, 0);
    if (res.status === 0) {
      assert.equal(res.json.ok, true, JSON.stringify(res.json.errors));
      assert.ok(Array.isArray(res.json.selection?.selectedPartIds));
      if (res.json.selection.selectedPartIds.length === 0) {
        assert.equal(res.json.disambiguation.decision, 'insufficient');
        assert.equal(res.json.disambiguation.bestId, null);
        assert.deepEqual(res.json.disambiguation.ranked, []);
        assert.ok(res.json.disambiguation.reasons.includes('no-hypotheses'), '空选必须给出清晰理由');
        assert.equal(res.json.fineGeometry.skipped, true, '空选时精细证据必须明确跳过');
        assert.equal(res.json.fineGeometry.available, false);
      }
      assert.ok(res.json.retakes.suggestions.length <= 3);
    } else {
      assert.equal(res.json.ok, false);
      assert.ok(res.json.errors.some((e) => e.code === 'plan-disambiguation-retakes-unavailable'),
        '若 43B 报出歧义邻接且 43C 缺失，必须显式诊断');
    }
    assert.equal(res.json.applied, 0);
    assert.equal(res.json.identityAccepted, false);
    assert.deepEqual(fs.readFileSync(fx.modelFile), modelBefore);
    assert.deepEqual(fs.readFileSync(fx.photosFile), photosBefore);
    assert.ok(!res.stdout.includes(tmp));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ───────────────────────── C4/C5：非空 ambiguities 真 CLI ───────────────────────── */

const SLOPE_CLI_VIEWS = Object.freeze([
  { id: 'front', az: 0, el: 0 },
  { id: 'right', az: 90, el: 0 },
  { id: 'back', az: 180, el: 0 },
  { id: 'left', az: 270, el: 0 },
  { id: 'front-up', az: 0, el: 35 },
  { id: 'right-up', az: 90, el: 35 },
  { id: 'back-up', az: 180, el: 35 },
  { id: 'left-up', az: 270, el: 35 },
]);

function buildSlopeModel(bp, { lockedPostB = false } = {}) {
  const b = createBuilder({ catalog: CATALOG, meta: { name: 'phase43-cli-slope', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 });
  b.add('3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 });
  b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
  b.add(bp, 4, { id: 'postB', on: 'deck', stud: 24, step: 2 });
  const model = b.model();
  if (lockedPostB) {
    const postB = model.parts.find((p) => p.id === 'postB');
    if (postB) postB.locked = true;
  }
  return model;
}

async function writeSlopeCliFixture(tmp, { lockedPostB = false } = {}) {
  const truth = buildSlopeModel('3298');
  const baseline = buildSlopeModel('3004', { lockedPostB });
  assert.equal(validate(truth, CATALOG, STRICT_OPTS).ok, true, 'truth slope model must be legal');
  assert.equal(validate(baseline, CATALOG, STRICT_OPTS).ok, true, 'baseline slope model must be legal');
  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(tmp, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];
  const size = 224;
  for (const viewSpec of SLOPE_CLI_VIEWS) {
    const raster = projectVisibleOwners(truth, CATALOG, {
      az: viewSpec.az, el: viewSpec.el, w: size, h: size, pad: 0.08,
    });
    const rawPhoto = Buffer.alloc(size * size * 4);
    const rawMask = Buffer.alloc(size * size * 4);
    for (let i = 0; i < raster.mask.length; i += 1) {
      const on = raster.mask[i] === 1;
      rawPhoto[i * 4] = on ? 200 : 245;
      rawPhoto[i * 4 + 1] = on ? 50 : 245;
      rawPhoto[i * 4 + 2] = on ? 50 : 245;
      rawPhoto[i * 4 + 3] = 255;
      const maskValue = on ? 255 : 0;
      rawMask[i * 4] = maskValue;
      rawMask[i * 4 + 1] = maskValue;
      rawMask[i * 4 + 2] = maskValue;
      rawMask[i * 4 + 3] = 255;
    }
    const photo = await sharp(rawPhoto, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    const mask = await sharp(rawMask, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    const photoFile = `${viewSpec.id}.png`;
    fs.writeFileSync(path.join(photosDir, photoFile), photo);
    fs.writeFileSync(path.join(masksDir, photoFile), mask);
    manifest.push({
      id: viewSpec.id, file: photoFile, kind: 'exterior', azimuth: viewSpec.az, elevation: viewSpec.el,
      width: size, height: size, sha256: sha256Hex(photo),
      foregroundMask: {
        file: path.join(masksDir, photoFile), photoSha256: sha256Hex(photo),
        sha256: sha256Hex(mask), method: 'analytic projection from truth model (phase43 disambiguation cli)', reviewed: true,
      },
    });
  }
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, baseline);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    modelFile, photosFile, photosDir, masksDir,
    cli: ['review-part-hypotheses', modelFile, '--photos', photosFile, '--dir', photosDir, '--mask-dir', masksDir],
  };
}

test('C4 非空 ambiguities 真 CLI：非零/零预算仅建议真实歧义实例、核验用途、无矛盾文案、无写回', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeSlopeCliFixture(tmp);
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);

    const baseArgs = [...fx.cli, '--auto-targets', '--adaptive', '--disambiguate', '--max-trials', '24'];
    const full = runCli([...baseArgs, '--max-retakes', '3', '--pretty']);
    assert.equal(full.status, 0, full.stdout || full.stderr);
    assert.equal(full.json?.ok, true, JSON.stringify(full.json?.errors));
    assert.deepEqual(full.json.errors, []);
    assert.equal(full.json.stats.inputs.autoTargets, true);
    assert.equal(full.json.stats.inputs.adaptive, true);
    assert.equal(full.json.stats.inputs.disambiguate, true);
    assert.equal(full.json.stats.inputs.fineGeometry, true);
    assert.deepEqual(full.json.selection.selectedPartIds, [], '单方向歧义不得唯一选中');
    assert.ok(Array.isArray(full.json.selection.ambiguities) && full.json.selection.ambiguities.length > 0,
      '本夹具必须产生非空 selection.ambiguities');
    const ambiguityIds = new Set();
    for (const amb of full.json.selection.ambiguities) {
      for (const id of amb.partIds || []) ambiguityIds.add(id);
    }
    assert.ok(ambiguityIds.has('postB'), '真实歧义范围应包含 postB');
    assert.equal(full.json.disambiguation.decision, 'insufficient', '无物理候选时消歧不得给出唯一');
    assert.equal(full.json.disambiguation.bestId, null);
    assert.deepEqual(full.json.disambiguation.ranked, []);
    assert.ok(full.json.disambiguation.reasons.includes('no-hypotheses'));
    assert.deepEqual(full.json.physical.hypotheses, []);
    assert.equal(full.json.physical.stats.evaluated, 0);
    const blocked = full.json.physical.blocked.find((b) => b.code === 'auto-targets-empty');
    assert.ok(blocked, '提前弃权必须留下 blocked 原因');
    assert.ok(blocked.msg.includes('未执行物理试换'));
    assert.ok(blocked.msg.includes('核验歧义邻接区域'), '新路径必须说明补拍核验用途');
    assert.ok(!blocked.msg.includes('不生成补拍建议'), '非空 ambiguities 新路径不得预判不生成补拍建议');
    assert.ok(!JSON.stringify(full.json.physical.blocked).includes('不生成补拍建议'), '物理阶段文案不得与后续核验补拍矛盾');

    const suggestions = full.json.retakes.suggestions;
    assert.ok(Array.isArray(suggestions) && suggestions.length > 0, '非零预算应给出保守核验建议');
    assert.ok(suggestions.length <= 3);
    for (const s of suggestions) {
      assert.ok(Array.isArray(s.partIds) && s.partIds.length > 0);
      for (const id of s.partIds) {
        assert.ok(ambiguityIds.has(id), `建议只能涉及真实歧义范围内的实例：${id}`);
      }
      if ('claimsDistinction' in s) assert.equal(s.claimsDistinction, false, '不得冒充候选已区分');
      assert.ok(!/已区分|已确认|身份已确认|实测机位已/.test(String(s.reason || '')), '文案不得冒充已区分或确认身份');
    }
    assert.equal(full.json.retakes.summary.decision, full.json.disambiguation.decision);
    assert.equal(full.json.applied, 0);
    assert.equal(full.json.identityAccepted, false);
    assert.ok(!full.stdout.includes(tmp), '报告不得泄漏临时路径');
    assert.ok(!/"frames"\s*:\s*\[/.test(full.stdout) && !full.stdout.includes('"owners"'), '报告不得含原始帧/owners');

    const zero = runCli([...baseArgs, '--max-retakes', '0', '--pretty']);
    assert.equal(zero.status, 0, zero.stdout || zero.stderr);
    assert.equal(zero.json?.ok, true, JSON.stringify(zero.json?.errors));
    assert.deepEqual(zero.json.selection.selectedPartIds, []);
    assert.ok(Array.isArray(zero.json.selection.ambiguities) && zero.json.selection.ambiguities.length > 0);
    assert.deepEqual(zero.json.retakes.suggestions, [], '零预算不得虚构补拍建议');
    assert.equal(zero.json.retakes.budget.maxRetakes, 0);
    assert.equal(zero.json.retakes.summary.decision, zero.json.disambiguation.decision);
    const zeroBlocked = zero.json.physical.blocked.find((b) => b.code === 'auto-targets-empty');
    assert.ok(zeroBlocked.msg.includes('未执行物理试换'));
    assert.ok(zeroBlocked.msg.includes('核验歧义邻接区域'));
    assert.ok(!zeroBlocked.msg.includes('不生成补拍建议'), '新路径不预判后续补拍（零预算同理）');
    assert.equal(zero.json.applied, 0);
    assert.equal(zero.json.identityAccepted, false);
    assert.ok(!zero.stdout.includes(tmp));

    assert.deepEqual(fs.readFileSync(fx.modelFile), modelBefore);
    assert.deepEqual(fs.readFileSync(fx.photosFile), photosBefore);
    assert.deepEqual(fileList(tmp), filesBefore, '本命令不得写回或持久化中间文件');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C5 非空 ambiguities 真 CLI：全锁时不发歧义线索与补拍建议、默认旧文案保留、无写回', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeSlopeCliFixture(tmp, { lockedPostB: true });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const res = runCli([
      ...fx.cli, '--auto-targets', '--adaptive', '--disambiguate',
      '--max-trials', '24', '--max-retakes', '3', '--pretty',
    ]);
    assert.equal(res.status, 0, res.stdout || res.stderr);
    assert.equal(res.json?.ok, true, JSON.stringify(res.json?.errors));
    assert.deepEqual(res.json.selection.selectedPartIds, []);
    assert.deepEqual(res.json.selection.ambiguities, [], '全保护时不得发可行动歧义线索');
    assert.deepEqual(res.json.retakes.suggestions, [], '无信号/全锁不得虚构补拍建议');
    assert.equal(res.json.retakes.summary.decision, res.json.disambiguation.decision);
    assert.equal(res.json.disambiguation.decision, 'insufficient');
    const blocked = res.json.physical.blocked.find((b) => b.code === 'auto-targets-empty');
    assert.ok(blocked);
    assert.match(blocked.msg, /未执行物理试换，不生成补拍建议$/, '无歧义线索时默认旧文案保持不变');
    assert.equal(res.json.applied, 0);
    assert.equal(res.json.identityAccepted, false);
    assert.ok(!res.stdout.includes(tmp));
    assert.deepEqual(fs.readFileSync(fx.modelFile), modelBefore);
    assert.deepEqual(fs.readFileSync(fx.photosFile), photosBefore);
    assert.deepEqual(fileList(tmp), filesBefore, '本命令不得写回或持久化中间文件');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
