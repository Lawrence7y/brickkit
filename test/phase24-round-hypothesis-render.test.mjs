/**
 * Phase 24-D：圆板双假设特写渲染编排（tools/round-hypothesis-render.mjs）。
 *
 * 分三层：
 *  1. **合成图单元测试**（注入 render + 注入 B，**不启动浏览器**）：原点和模型复用、相机/分辨率/
 *     RGB/mask、标签泄漏、候选实际增删、来源一致、B 错回包/外来 photoId/大图、漂移、用量限制、
 *     输入不变与确定性。
 *  2. **真实冒烟**（小型 Builder 模型 + 真 renderRoundCloseups + 假 B）：验证真实像素能走通
 *     「基线一次 + 候选逐次」的编排；无可用渲染环境时自动 skip。
 *
 * 只跑本文件：`node --test test/phase24-round-hypothesis-render.test.mjs`。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, PLATE } from '../src/core/core.js';
import { compareRoundRenders, LIMITS } from '../tools/round-hypothesis-render.mjs';
import { renderRoundCloseups } from '../tools/round-closeup-render.mjs';
import { makeRetakeCamera } from '../tools/retake-visibility.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

// ───────────────────────── 最小合成夹具 ─────────────────────────

const SIZE = 8;
const DIMS = { xStuds: 8, zStuds: 2, yPlates: 3 };

/** 只要 partBoxes 能算就行：3001（4×2×3）与 85861（1×1×1 圆板）。 */
const CATALOG = {
  parts: {
    '3001': { size: [4, 2], h: 3, kind: 'brick' },
    '85861': { size: [1, 1], h: 1, kind: 'round' },
  },
  colors: {},
};

/** 基线：两块 3001 沿 x 并排，最小角恰好 [0,0,0]。 */
const BASELINE = {
  parts: [
    { id: 'a', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'b', part: '3001', color: 1, at: [4, 0, 0], rot: 0, step: 1 },
  ],
};

/** 一个合法的物理有效 round 候选：拆掉 b、在原位补一颗 85861（最小角仍为 [0,0,0]）。 */
function makeCandidate(over = {}) {
  return {
    id: 'k1',
    kind: 'round',
    model: {
      parts: [
        { id: 'a', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
        { id: 'c', part: '85861', color: 1, at: [4, 0, 0], rot: 0, step: 1 },
      ],
    },
    removedIds: ['b'],
    addedIds: ['c'],
    physical: { valid: true, reasons: [] },
    ...over,
  };
}

function makeShots(size = SIZE) {
  const base = { cy: 0.6, cz: 1, hw: 2, hh: 2, dir: [0, 0, 1], u_axis: [1, 0, 0], v_axis: [0, 1, 0] };
  return ['c1', 'c2', 'c3'].map((photoId, i) => ({
    photoId, az: 0, el: 30, size, zoom: 2,
    cam: { ...base, cx: 2 + i * 0.25 },
  }));
}

/** 用计划相机造一组合法渲染视图（字段集与 renderRoundCloseups 一致，但不带真实像素）。 */
function syntheticViews(shots, method = 'test-render') {
  return shots.map((shot) => ({
    photoId: shot.photoId, az: shot.az, el: shot.el, roll: 0,
    w: shot.size, h: shot.size,
    cam: { ...shot.cam, minXc: -1, maxXc: 1, minYc: -1, maxYc: 1 },
    mask: new Uint8Array(shot.size * shot.size),
    colorImg: new Uint8Array(4 * shot.size * shot.size),
    bbox: { minX: 0, minY: 0, maxX: shot.size - 1, maxY: shot.size - 1 },
    alignMode: 'ndc', uniform: null, method, closeup: true, zoom: shot.zoom,
  }));
}

function makeGrid(shots) {
  return {
    xStuds: DIMS.xStuds, zStuds: DIMS.zStuds, yPlates: DIMS.yPlates,
    colorViews: syntheticViews(shots),
    projectVoxelToView: () => [0, 0],
  };
}

/** 计数用的合成渲染器；`impl({args,views,calls,index})` 可篡改输出以测反例。 */
function makeRender({ impl = null } = {}) {
  const calls = [];
  const render = async (args) => {
    const index = calls.length;
    calls.push(args);
    const views = syntheticViews(args.shots, `test-render#${index}`);
    return impl ? impl({ args, views, calls, index }) : views;
  };
  return { render, calls };
}

/** 默认合法 B：返回小型、来源正确的 23-B 形状回包；`impl({args,base,calls,index})` 可篡改。 */
function makeScorer({ impl = null } = {}) {
  const calls = [];
  const scoreRoundHypothesis = (args) => {
    const index = calls.length;
    calls.push(args);
    const base = {
      supported: true,
      score: 0.5,
      reason: '合成测试：证据足以支撑',
      evidence: [args.roundViews[0].photoId, args.roundViews[1].photoId],
      views: args.roundViews.map((v) => ({ photoId: v.photoId, state: 'weak', reason: 'synthetic', measured: 0 })),
    };
    return impl ? impl({ args, base, calls, index }) : base;
  };
  return { scoreRoundHypothesis, calls };
}

/** 一套完整合法输入。 */
function scenario({ candidateCount = 1 } = {}) {
  const shots = makeShots();
  const candidates = Array.from({ length: candidateCount }, (_, i) => makeCandidate({ id: `k${i + 1}` }));
  const grid = makeGrid(shots);
  const renderer = makeRender();
  const scorer = makeScorer();
  const opts = {
    model: BASELINE,
    catalog: CATALOG,
    grid,
    candidates,
    shots,
    scoreRoundHypothesis: scorer.scoreRoundHypothesis,
    render: renderer.render,
  };
  return { opts, shots, candidates, grid, renderer, scorer };
}

const cameraIdentity = (views) => views.map((v) => JSON.stringify([
  v.photoId, v.w, v.h, v.cam.cx, v.cam.cy, v.cam.cz, ...v.cam.dir, ...v.cam.u_axis, ...v.cam.v_axis, v.cam.hw, v.cam.hh,
]));

// ───────────────────────── 1. 正常流程 ─────────────────────────

test('24-D 正常流程：基线只渲染一次、候选逐个渲染、交给 B 的输入精确六键且无标签', async () => {
  const s = scenario({ candidateCount: 2 });
  const { byId, stats } = await compareRoundRenders(s.opts);

  // 渲染次数：1 基线 + 2 候选，按顺序、同一组相机。
  assert.equal(s.renderer.calls.length, 3, '必须渲染 1 次基线 + 每个候选 1 次');
  assert.equal(s.renderer.calls[0].model, BASELINE, '第一次必须渲染完整重建基线');
  assert.equal(s.renderer.calls[1].model, s.candidates[0].model, '第二、三次必须渲染候选模型（顺序执行）');
  assert.equal(s.renderer.calls[2].model, s.candidates[1].model);
  assert.deepEqual(s.renderer.calls[0].dims, { xStuds: 8, zStuds: 2, yPlates: 3 }, '渲染必须用网格声明尺寸');
  const expectedShots = s.shots.map(({ photoId, az, el, size, zoom, cam }) => ({ photoId, az, el, size, zoom, cam: { ...cam } }));
  for (const call of s.renderer.calls) {
    assert.deepEqual(call.shots, expectedShots, '每个模型都必须用同一组三张相机（不重新取景/不重新居中）');
    assert.ok(call.shots.every((x) => !('coveredIds' in x)), '计划侧标签不得进入渲染');
  }

  // 统计计入实际渲染量。
  assert.deepEqual(stats.limits, LIMITS);
  assert.equal(stats.candidates, 2);
  assert.equal(stats.baselineRendered, 1);
  assert.equal(stats.modelsRendered, 3, '模型渲染计数必须准确（1 基线 + 2 候选）');
  assert.equal(stats.viewsRendered, 9, '视图渲染计数必须准确（(1+2)×3）');
  assert.equal(stats.viewsPerModel, 3);
  assert.equal(stats.imagesReleased, 9, '基线+候选共 9 张视图的像素都要释放');

  // B 被逐个调用，输入恰好六个契约键、不含任何额外标签。
  assert.equal(s.scorer.calls.length, 2);
  const square = s.scorer.calls[0].squareViews;
  for (let i = 0; i < s.scorer.calls.length; i++) {
    const args = s.scorer.calls[i];
    assert.deepEqual(Object.keys(args).sort(), ['candidate', 'catalog', 'grid', 'model', 'roundViews', 'squareViews'],
      'scoreRoundHypothesis 的输入必须恰好六个键（不得带额外标签）');
    assert.equal(args.model, BASELINE, 'B 必须拿到完整重建基线');
    assert.equal(args.candidate, s.candidates[i], 'B 必须拿到当前候选（不串号）');
    assert.equal(args.catalog, CATALOG);
    assert.equal(args.grid, s.grid, 'B 必须拿到同一个观测网格（来源一致）');
    assert.equal(args.squareViews, square, '基线视图必须共享同一份（只渲染一次）');
    assert.deepEqual(cameraIdentity(args.roundViews), cameraIdentity(args.squareViews),
      '候选视图与共享基线必须是同一相机框（无漂移）');
  }

  // byId 键集与候选 id 集完全一致；值就是 B 的回包形状。
  assert.deepEqual([...byId.keys()].sort(), ['k1', 'k2']);
  for (const [id, result] of byId) {
    assert.ok(['k1', 'k2'].includes(id), `byId 出现越界的候选 id：${id}`);
    assert.equal(result.supported, true);
    assert.equal(result.score, 0.5);
    assert.ok(result.reason.trim().length > 0);
    assert.ok(Array.isArray(result.views), 'B 回包应带回逐视角小型诊断');
    assert.deepEqual(result.views.map((v) => v.photoId), expectedShots.map((x) => x.photoId));
  }

  // 评完即释放：共享基线与候选视图的像素都被置空（报告不保留整图）。
  for (const view of s.scorer.calls[0].squareViews) {
    assert.equal(view.mask, null, '共享基线像素必须释放');
    assert.equal(view.colorImg, null);
  }
  for (const args of s.scorer.calls) {
    for (const view of args.roundViews) {
      assert.equal(view.mask, null, '候选像素必须在评分后释放');
      assert.equal(view.colorImg, null);
    }
  }
});

test('24-D 无候选：不渲染、不调用 B、统计归零（空输入是「不适用」而非错误）', async () => {
  const shots = makeShots();
  const grid = makeGrid(shots);
  const renderer = makeRender();
  const scorer = makeScorer();
  const { byId, stats } = await compareRoundRenders({
    model: BASELINE, catalog: CATALOG, grid, candidates: [], shots: [],
    scoreRoundHypothesis: scorer.scoreRoundHypothesis, render: renderer.render,
  });
  assert.equal(byId.size, 0);
  assert.equal(renderer.calls.length, 0, '无候选时不得渲染');
  assert.equal(scorer.calls.length, 0, '无候选时不得调用 B');
  assert.equal(stats.candidates, 0);
  assert.equal(stats.baselineRendered, 0);
  assert.equal(stats.modelsRendered, 0);
  assert.equal(stats.viewsRendered, 0);
  assert.equal(stats.imagesReleased, 0);
});

test('24-D 输入不被修改（不改 model/candidates/shots/grid 相机）', async () => {
  const s = scenario({ candidateCount: 2 });
  const before = {
    model: JSON.stringify(s.opts.model),
    candidates: JSON.stringify(s.opts.candidates),
    shots: JSON.stringify(s.opts.shots),
    grid: JSON.stringify({
      dims: [s.grid.xStuds, s.grid.zStuds, s.grid.yPlates],
      views: s.grid.colorViews.map((v) => [v.photoId, v.w, v.h, ...Object.values(v.cam)]),
    }),
  };
  await compareRoundRenders(s.opts);
  assert.equal(JSON.stringify(s.opts.model), before.model, '基线模型不得被改动');
  assert.equal(JSON.stringify(s.opts.candidates), before.candidates, '候选不得被改动');
  assert.equal(JSON.stringify(s.opts.shots), before.shots, '计划相机不得被改动');
  assert.equal(JSON.stringify({
    dims: [s.grid.xStuds, s.grid.zStuds, s.grid.yPlates],
    views: s.grid.colorViews.map((v) => [v.photoId, v.w, v.h, ...Object.values(v.cam)]),
  }), before.grid, '观测网格不得被改动');
});

test('24-D 确定性：同一输入两次调用得到相同的 byId 摘要与 stats', async () => {
  const a = scenario({ candidateCount: 2 });
  const b = scenario({ candidateCount: 2 });
  const ra = await compareRoundRenders(a.opts);
  const rb = await compareRoundRenders(b.opts);
  assert.deepEqual([...ra.byId.keys()], [...rb.byId.keys()]);
  const digest = (r) => JSON.stringify([...r.byId].map(([id, v]) => [id, v.supported, v.score, v.reason, v.evidence]));
  assert.equal(digest(ra), digest(rb));
  assert.deepEqual(ra.stats, rb.stats);
});

// ───────────────────────── 2. 原点（最小角）与漂移 ─────────────────────────

test('24-D 原点：基线或候选 partBoxes 最小角非 [0,0,0] 时显式拒绝（不渲染任何图）', async () => {
  // 基线整体挪到 x+1：最小角 [1,0,0]。
  {
    const s = scenario();
    const shifted = { parts: BASELINE.parts.map((p) => ({ ...p, at: [p.at[0] + 1, p.at[1], p.at[2]] })) };
    s.opts.model = shifted;
    await assert.rejects(() => compareRoundRenders(s.opts), /\[0,0,0\]|最小角/);
    assert.equal(s.renderer.calls.length, 0, '发现原点漂移必须在渲染前失败');
  }
  // 候选最小角 [1,0,0]：差集仍与声明一致（removed=[b] / added=[c]），只是整体偏移。
  {
    const s = scenario();
    s.opts.candidates = [makeCandidate({
      id: 'k1',
      model: {
        parts: [
          { id: 'a', part: '3001', color: 4, at: [1, 0, 0], rot: 0, step: 1 },
          { id: 'c', part: '85861', color: 1, at: [5, 0, 0], rot: 0, step: 1 },
        ],
      },
    })];
    await assert.rejects(() => compareRoundRenders(s.opts), /\[1,0,0\]|最小角|漂移/);
    assert.equal(s.renderer.calls.length, 0, '候选原点漂移必须在渲染前失败');
  }
});

// ───────────────────────── 3. 相机 / 分辨率 / RGB / mask / 标签 ─────────────────────────

test('24-D 渲染回包校验：错相机、错分辨率、坏 mask/RGB、标签泄漏都拒绝', async (t) => {
  const rejectWith = async (impl, re) => {
    const s = scenario();
    s.opts.render = makeRender({ impl }).render;
    await assert.rejects(() => compareRoundRenders(s.opts), re);
  };
  const patchBaselineView = (patch) => ({ views, index }) => {
    if (index === 0) Object.assign(views[0], patch);
    return views;
  };
  const patchBaselineCam = (patch) => ({ views, index }) => {
    if (index === 0) views[0].cam = { ...views[0].cam, ...patch };
    return views;
  };

  await t.test('错相机（中心被改）', () => rejectWith(({ views, index }) => {
    if (index === 0) views[0].cam = { ...views[0].cam, cx: views[0].cam.cx + 1 };
    return views;
  }, /错相机|相机与计划不一致|重新取景/));

  await t.test('错相机（方向）', () => rejectWith(({ views, index }) => {
    if (index === 0) views[0].cam = { ...views[0].cam, dir: [1, 0, 0] };
    return views;
  }, /错相机|相机与计划不一致/));

  await t.test('错相机（半幅）', () => rejectWith(patchBaselineCam({ hw: 3, hh: 3 }), /错相机|相机与计划不一致/));

  await t.test('错分辨率', () => rejectWith(patchBaselineView({ w: SIZE + 1 }), /不是 .*×|分辨率/));

  await t.test('mask 长度不符', () => rejectWith(patchBaselineView({ mask: new Uint8Array(SIZE * SIZE - 1) }), /mask/));

  await t.test('colorImg 不是 RGB/RGBA', () => rejectWith(patchBaselineView({ colorImg: new Uint8Array(SIZE * SIZE * 2) }), /colorImg/));

  await t.test('缺 colorImg', () => rejectWith(patchBaselineView({ colorImg: undefined }), /colorImg/));

  await t.test('视图夹带零件/几何/计划标签', async () => {
    await rejectWith(patchBaselineView({ partIds: ['a'] }), /白名单|标签|夹带/);
    await rejectWith(patchBaselineView({ coveredIds: ['k1'] }), /白名单|标签|夹带/);
    await rejectWith(patchBaselineView({ model: BASELINE }), /白名单|标签|夹带/);
  });

  await t.test('视图数不符 / 错序', async () => {
    await rejectWith(({ views }) => views.slice(0, 2), /渲染 2 张|不符/);
    await rejectWith(({ views }) => { const v = views.slice(); [v[0], v[1]] = [v[1], v[0]]; return v; }, /不同序|错位/);
  });
});

// ───────────────────────── 4. 候选校验与实际增删 ─────────────────────────

test('24-D 候选校验：非 round / 物理无效 / 差集不符 / 重号都拒绝', async (t) => {
  const rejectWith = async (mutate, re) => {
    const s = scenario();
    mutate(s.opts);
    await assert.rejects(() => compareRoundRenders(s.opts), re);
    assert.equal(s.renderer.calls.length, 0, '候选非法必须在渲染前失败');
  };

  await t.test('kind 非 round', () => rejectWith((o) => { o.candidates = [makeCandidate({ kind: 'variant' })]; }, /kind|round/));
  await t.test('physical.valid=false', () => rejectWith((o) => {
    o.candidates = [makeCandidate({ physical: { valid: false, reasons: ['碰撞'] } })];
  }, /物理有效/));
  await t.test('缺 physical', () => rejectWith((o) => { o.candidates = [makeCandidate({ physical: undefined })]; }, /physical/));
  await t.test('removedIds 与实际差集不符', () => rejectWith((o) => { o.candidates = [makeCandidate({ removedIds: ['a'] })]; }, /removedIds/));
  await t.test('addedIds 与实际差集不符', () => rejectWith((o) => { o.candidates = [makeCandidate({ addedIds: [] })]; }, /addedIds/));
  await t.test('缺少 removedIds/addedIds', () => rejectWith((o) => {
    o.candidates = [makeCandidate({ removedIds: undefined })];
  }, /removedIds|addedIds/));
  await t.test('候选 id 重复', () => rejectWith((o) => {
    o.candidates = [makeCandidate({ id: 'dup' }), makeCandidate({ id: 'dup' })];
  }, /重复/));
  await t.test('候选不是对象 / 缺 model', () => rejectWith((o) => { o.candidates = [null]; }, /不是对象/));

  await t.test('候选过多超过用量上限', () => rejectWith((o) => {
    o.candidates = Array.from({ length: LIMITS.maxCandidates + 1 }, (_, i) => makeCandidate({ id: `x${i}` }));
  }, /预算|上限|超过/));
});

// ───────────────────────── 5. 观测网格来源一致 ─────────────────────────

test('24-D 来源一致：观测网格缺特写/重号/错相机/错分辨率/坏 RGB 都拒绝（渲染前）', async (t) => {
  const rejectWith = async (mutate, re) => {
    const s = scenario();
    mutate(s.opts.grid.colorViews);
    await assert.rejects(() => compareRoundRenders(s.opts), re);
    assert.equal(s.renderer.calls.length, 0, '观测来源不一致必须在渲染前失败');
  };

  await t.test('缺一张同名特写（漏项）', () => rejectWith((views) => views.splice(0, 1), /恰好 1|来源不一致|漏项/));
  await t.test('同名特写重复（重号）', () => rejectWith((views) => views.push({ ...views[0] }), /恰好 1|重号/));
  await t.test('观测特写相机与计划不符', () => rejectWith((views) => {
    views[0].cam = { ...views[0].cam, cx: views[0].cam.cx + 1 };
  }, /相机与计划不一致|来源不一致/));
  await t.test('观测特写分辨率不符', () => rejectWith((views) => { views[0].w = SIZE + 1; }, /分辨率/));
  await t.test('观测特写 mask 长度不符', () => rejectWith((views) => { views[0].mask = new Uint8Array(3); }, /mask/));
  await t.test('观测特写 colorImg 不是 RGB/RGBA', () => rejectWith((views) => {
    views[0].colorImg = new Uint8Array(SIZE * SIZE * 2);
  }, /colorImg/));
});

// ───────────────────────── 6. 相机计划校验 ─────────────────────────

test('24-D 三张相机校验：数量/重复/坏 zoom/坏 size/坏 cam 都拒绝', async (t) => {
  const rejectWith = async (mutate, re) => {
    const s = scenario();
    mutate(s.opts);
    await assert.rejects(() => compareRoundRenders(s.opts), re);
  };
  await t.test('shots 非数组', () => rejectWith((o) => { o.shots = 'nope'; }, /shots 必须是数组/));
  await t.test('不是恰好三张', () => rejectWith((o) => { o.shots = o.shots.slice(0, 2); }, /恰好 3|三张/));
  await t.test('photoId 重复', () => rejectWith((o) => { o.shots = [o.shots[0], { ...o.shots[1], photoId: o.shots[0].photoId }, o.shots[2]]; }, /重复/));
  await t.test('zoom<=1', () => rejectWith((o) => { o.shots = o.shots.map((x, i) => (i === 0 ? { ...x, zoom: 1 } : x)); }, /zoom/));
  await t.test('size 非法', () => rejectWith((o) => { o.shots = o.shots.map((x, i) => (i === 0 ? { ...x, size: 0 } : x)); }, /size/));
  await t.test('cam 缺 dir', () => rejectWith((o) => {
    const cam = { ...o.shots[0].cam };
    delete cam.dir;
    o.shots = o.shots.map((x, i) => (i === 0 ? { ...x, cam } : x));
  }, /dir/));
});

// ───────────────────────── 7. B 错回包 / 来源 / 大图 / 同步 ─────────────────────────

test('24-D B 回包校验：形状错误 / 外来 photoId / 夹带大图 / 非同步都拒绝', async (t) => {
  const rejectWith = async (impl, re) => {
    const s = scenario();
    s.opts.scoreRoundHypothesis = makeScorer({ impl }).scoreRoundHypothesis;
    await assert.rejects(() => compareRoundRenders(s.opts), re);
  };

  await t.test('回包不是对象（null）', () => rejectWith(() => null, /错回包|不是对象/));
  await t.test('supported 非布尔', () => rejectWith(({ base }) => ({ ...base, supported: 'yes' }), /supported/));
  await t.test('score 非有限数', () => rejectWith(({ base }) => ({ ...base, score: Number.NaN }), /score/));
  await t.test('score 越界', () => rejectWith(({ base }) => ({ ...base, score: 1.5 }), /score/));
  await t.test('reason 为空', () => rejectWith(({ base }) => ({ ...base, reason: '   ' }), /reason/));
  await t.test('evidence 非数组', () => rejectWith(({ base }) => ({ ...base, evidence: 'c1' }), /evidence/));
  await t.test('evidence 引用外来 photoId（来源不一致）', () => rejectWith(({ base }) => ({ ...base, evidence: ['c1', 'zzz'] }), /来源不一致/));
  await t.test('views 含外来 photoId（来源不一致）', () => rejectWith(({ base }) => ({ ...base, views: [{ photoId: 'zzz' }] }), /来源不一致/));
  await t.test('views 夹带大图（不得送进报告）', () => rejectWith(({ base }) => ({
    ...base, views: [{ photoId: 'c1', colorImg: new Uint8Array(SIZE * SIZE * 4) }],
  }), /图像|大图/));
  await t.test('B 不是同步纯函数（返回 Promise）', () => rejectWith(({ base }) => Promise.resolve(base), /同步/));
});

// ───────────────────────── 8. B 漂移（重新居中）──────────────────────────

test('24-D B 重新居中：修改共享基线或候选的相机指纹都被拒绝', async (t) => {
  await t.test('B 改候选相机（漂移）', async () => {
    const s = scenario();
    s.opts.scoreRoundHypothesis = makeScorer({
      impl: ({ args, base }) => {
        args.roundViews[0].cam = { ...args.roundViews[0].cam, cx: args.roundViews[0].cam.cx + 5 };
        return base;
      },
    }).scoreRoundHypothesis;
    await assert.rejects(() => compareRoundRenders(s.opts), /漂移|重新居中|相机/);
  });

  await t.test('B 改共享基线相机', async () => {
    const s = scenario();
    s.opts.scoreRoundHypothesis = makeScorer({
      impl: ({ args, base }) => {
        args.squareViews[0].cam = { ...args.squareViews[0].cam, hw: 9 };
        return base;
      },
    }).scoreRoundHypothesis;
    await assert.rejects(() => compareRoundRenders(s.opts), /漂移|相机|改动/);
  });
});

// ───────────────────────── 9. 注入开关 ─────────────────────────

test('24-D 必须注入同步纯函数 B；render 可注入', async () => {
  const s = scenario();
  await assert.rejects(() => compareRoundRenders({ ...s.opts, scoreRoundHypothesis: undefined }), /scoreRoundHypothesis/);
  await assert.rejects(() => compareRoundRenders({ ...s.opts, scoreRoundHypothesis: async () => ({}) }), /scoreRoundHypothesis|同步/);
  await assert.rejects(() => compareRoundRenders({ ...s.opts, render: 123 }), /render/);
});

// ───────────────────────── 10. 真实冒烟（真渲染 + 假 B）─────────────────────────

function readJSON(rel) { return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')); }
function buildCatalog() {
  return {
    parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts, {}),
    colors: readJSON('catalog/colors.json').colors,
  };
}

function probeChromium() {
  const cands = [
    process.env.CHROMIUM_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  return cands.some((p) => { try { return fs.existsSync(p); } catch { return false; } });
}

test('24-D 真实冒烟：小型 Builder 模型走通真渲染（基线一次 + 候选一次）', async (t) => {
  const viewerOk = fs.existsSync(path.join(ROOT, 'dist', 'viewer.html'));
  const mirrorOk = fs.existsSync(path.join(ROOT, 'catalog', 'ldraw'));
  if (!probeChromium() || !viewerOk || !mirrorOk) {
    t.skip(`没有可用的离线渲染环境（chromium=${probeChromium()} viewer=${viewerOk} ldraw=${mirrorOk}）`);
    return;
  }
  const catalog = buildCatalog();
  const SMOKE = 128;
  const dims = { xStuds: 8, zStuds: 2, yPlates: 3 };
  // 基线：两块 3001 并排（最小角 [0,0,0]）；候选：去掉第二块、原位补一颗 85861。
  const baseline = {
    parts: [
      { id: 'a', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'b', part: '3001', color: 1, at: [4, 0, 0], rot: 0, step: 1 },
    ],
  };
  const candidateModel = {
    parts: [
      { id: 'a', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'c', part: '85861', color: 1, at: [4, 0, 0], rot: 0, step: 1 },
    ],
  };
  const poses = [{ az: 0, el: 20 }, { az: 70, el: 25 }, { az: -70, el: 30 }];
  const shots = poses.map((pose, i) => {
    const wide = makeRetakeCamera({ dims, az: pose.az, el: pose.el, size: SMOKE });
    const zoom = 2;
    return {
      photoId: `smoke-${i}`, az: pose.az, el: pose.el, size: SMOKE, zoom,
      cam: {
        cx: dims.xStuds / 2, cy: (dims.yPlates * PLATE) / 2, cz: dims.zStuds / 2,
        hw: wide.hw / zoom, hh: wide.hw / zoom,
        dir: wide.dir, u_axis: wide.u_axis, v_axis: wide.v_axis,
      },
    };
  });
  // 观测网格：用真实渲染出的特写作为「已观测」的 3 张（模拟 extendGrid 追加后的观测网格）。
  const observed = await renderRoundCloseups({ model: baseline, catalog, dims, shots });
  const grid = {
    xStuds: dims.xStuds, zStuds: dims.zStuds, yPlates: dims.yPlates,
    colorViews: observed,
    projectVoxelToView: () => [0, 0],
  };
  const candidate = {
    id: 'smoke-round', kind: 'round', model: candidateModel,
    removedIds: ['b'], addedIds: ['c'], physical: { valid: true, reasons: [] },
  };
  let scoreCalls = 0;
  const scoreRoundHypothesis = (args) => {
    scoreCalls++;
    return {
      supported: true, score: 0.5, reason: '真实冒烟（假 B）',
      evidence: [args.roundViews[0].photoId, args.roundViews[1].photoId],
      views: args.roundViews.map((v) => ({ photoId: v.photoId, state: 'weak', reason: 'smoke', measured: 0 })),
    };
  };
  const { byId, stats } = await compareRoundRenders({
    model: baseline, catalog, grid, candidates: [candidate], shots, scoreRoundHypothesis,
  });
  assert.equal(scoreCalls, 1);
  assert.deepEqual([...byId.keys()], ['smoke-round']);
  assert.equal(stats.modelsRendered, 2, '真实冒烟：基线 1 + 候选 1');
  assert.equal(stats.viewsRendered, 6, '真实冒烟：(1+1)×3');
  assert.equal(stats.imagesReleased, 6);
  for (const view of observed) {
    assert.ok(view.mask && view.colorImg, '观测网格的特写必须带真实 mask 与 RGB（D 不释放它们）');
  }
});
