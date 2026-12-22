// Phase 45 B: `locateStructure` / `rankStructure` independent synthetic tests.
//
// Self-contained: uses the production merged catalog (parts-ldraw + parts + colors),
// production `createBuilder`, real `createBaselineProjectionFrame` /
// `projectVisibleOwnersWithFrame` / official DAT fine silhouettes, and real
// `registerViews`-compatible registration provenance (`prepareContexts` reproduces
// `registration.owners` bit-for-bit). No dependency on A/C work; no network; no disk writes.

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
import { partConnectors, snapPart } from '../src/core/connectors/matching.js';
import {
  createFineGeometryProvider,
} from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView } from '../src/core/photos/fine-part-raster.js';
import {
  locateStructure,
  rankStructure,
  STRUCTURE_EVIDENCE_FORMAT,
  STRUCTURE_EVIDENCE_VERSION,
  STRUCTURE_EVIDENCE_THRESHOLDS,
} from '../src/core/photos/structure-evidence.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CATALOG = {
  parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts),
  colors: read('catalog/colors.json').colors,
};
const clone = (v) => JSON.parse(JSON.stringify(v));
const sha64 = (tag) => createHash('sha256').update(String(tag)).digest('hex');

/* ───────────────────────── Model / context helpers ───────────────────────── */

function makeModel(puts) {
  const b = createBuilder({ catalog: CATALOG, meta: { name: 'phase45-evidence-fixture' } });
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
 * One synthetic registered context pair matching `loadFreshCorrectionContext` shape:
 * photo mask comes from the truth model (fine triangle silhouette by default, or box
 * silhouette with source:'box'); registration.owners is the real baseline box projection
 * warped identically so `prepareContexts` reproduces it bit-for-bit.
 */
function makeContext(baseModel, truthModel, {
  photoId,
  az = 0,
  el = 8,
  roll = 0,
  w = 96,
  h = 96,
  transform = { scale: 0.85, dx: 8, dy: 8, roll: 0 },
  shaTag = null,
  source = 'fine',
  degraded = false,
} = {}) {
  const bf = createBaselineProjectionFrame(baseModel, CATALOG, { az, el, w, h, pad: REGISTER_PAD });
  const boxBase = projectVisibleOwnersWithFrame(baseModel, CATALOG, bf, { allowExpand: false });
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, transform);
  const mask = new Uint8Array(w * h);
  if (source === 'fine') {
    const provider = createFineGeometryProvider(CATALOG);
    const items = truthModel.parts
      .filter((p) => CATALOG.parts[p.part] && CATALOG.parts[p.part].occupies !== false)
      .map((p) => {
        const wt = provider.worldTrianglesFor(p);
        assert.ok(wt.triangles, `truth part ${p.part} 缺官方精细三角面: ${wt.reason}`);
        return { id: p.id, triangles: wt.triangles };
      });
    const fineTruth = rasterizeFineView(items, bf, { allowExpand: true });
    for (let y = 0; y < h; y += 1) {
      let sxF = sxBase + y * vx;
      let syF = syBase + y * vy;
      for (let x = 0; x < w; x += 1) {
        const sx = Math.floor(sxF);
        const sy = Math.floor(syF);
        const lx = sx - fineTruth.offX;
        const ly = sy - fineTruth.offY;
        if (lx >= 0 && lx < fineTruth.rw && ly >= 0 && ly < fineTruth.rh
          && fineTruth.mask[ly * fineTruth.rw + lx]) mask[y * w + x] = 1;
        sxF += ux;
        syF += uy;
      }
    }
  } else {
    const truth = projectVisibleOwnersWithFrame(truthModel, CATALOG, bf, { allowExpand: true });
    for (let y = 0; y < h; y += 1) {
      let sxF = sxBase + y * vx;
      let syF = syBase + y * vy;
      for (let x = 0; x < w; x += 1) {
        const sx = Math.floor(sxF);
        const sy = Math.floor(syF);
        const lx = sx - truth.offX;
        const ly = sy - truth.offY;
        if (lx >= 0 && lx < truth.rw && ly >= 0 && ly < truth.rh
          && truth.mask[ly * truth.rw + lx]) mask[y * w + x] = 1;
        sxF += ux;
        syF += uy;
      }
    }
  }
  const owners = warpOwners(boxBase.owners, w, h, transform);
  const sha = sha64(shaTag || photoId);
  const frame = {
    photoId, kind: 'exterior', sha256: sha, az, el, roll, rollLocked: true,
    w, h, rgba: new Uint8Array(w * h * 4), mask, degraded,
  };
  const registration = {
    photoId, sha256: sha, kind: 'exterior', w, h,
    status: 'registered', reasons: [],
    pose: { az, el, roll: transform.roll },
    iou: 0.85, initialIoU: 0.85,
    transform: { ...transform },
    owners,
    ids: boxBase.ids.slice(),
  };
  return { frame, registration };
}

function makeViews(baseModel, truthModel, azs = [0, 90, 180, 270], opts = {}) {
  return azs.map((az, i) => makeContext(baseModel, truthModel, {
    photoId: `v${i}`, az, el: 8, ...opts,
  }));
}

/* ───────────────────────── Shared fixtures ───────────────────────── */

// Small flat deck + two bricks mounted inside the baseline framing (so added/removed
// silhouettes stay in-frame and are observable by the fixed baseline camera).
function deckBase() {
  return makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],      // 4x4 plate
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],   // 1x2 brick
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],   // 1x2 brick
  ]);
}

function deckWithMissing({ part = '3005', stud = 10 } = {}) {
  return makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
    [part, 4, { id: 'm', on: 'deck', stud, step: 3 }],
  ]);
}

// Baseline with two adjacent surplus bricks x,y (touch along z); truth is just the deck.
function adjacentExtraBase() {
  return makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'x', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'y', on: 'deck', stud: 1, step: 2 }],   // box x0..2 z1..2 touches x
  ]);
}

function deckOnlyTruth() {
  return makeModel([['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }]]);
}

function assertCompactResultShape(result) {
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result, 'result 必须可 JSON 往返');
  const stack = [result];
  const seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (seen.has(cur)) continue;
    seen.add(cur);
    assert.ok(!ArrayBuffer.isView(cur), '结果不得含 TypedArray');
    assert.ok(!Buffer.isBuffer(cur), '结果不得含 Buffer');
    assert.ok(!(cur instanceof Date), '结果不得含 Date');
    for (const key of Object.keys(cur)) {
      assert.ok(!['mask', 'owners', 'frame', 'registration', 'photoMask', 'baseOwners',
        'classId', 'maskHash', 'maskHashes', 'proofByPhotoId', 'fineProof', 'maskEquivTracker'].includes(key),
      `结果不得含像素缓冲/内部等价证明字段 ${key}`);
      const v = cur[key];
      if (v && typeof v === 'object') stack.push(v);
    }
  }
  const text = JSON.stringify(result);
  assert.ok(!text.includes(ROOT) && !text.includes('catalog/ldraw-full'), '结果不得含绝对路径或 DAT 路径');
  assert.equal(result.applied, 0);
  assert.equal(result.identityAccepted, false);
}

/* ───────────────────────── locateStructure ───────────────────────── */

test('45B-locate-01: 正确基线（精细照片）→ 不产生任何结构证据', () => {
  const base = deckBase();
  const res = locateStructure(base, CATALOG, makeViews(base, base));
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.hints, { anchors: [], removeIds: [], groups: [] });
  assert.ok(res.reasons.includes('fine-baseline-explains-all'));
  assert.equal(res.stats.truncated, false);
  assert.equal(res.stats.fineBaseline.explainsAllSilhouettes, true);
  assert.equal(res.applied, 0);
  assert.equal(res.identityAccepted, false);
  assertCompactResultShape(res);
});

test('45B-locate-02: 正确基线（方盒合成照片）→ 方盒基线零误差，同样不误报', () => {
  const base = deckBase();
  const res = locateStructure(base, CATALOG, makeViews(base, base, [0, 90, 180, 270], { source: 'box' }));
  assert.equal(res.ok, true);
  assert.deepEqual(res.hints, { anchors: [], removeIds: [], groups: [] });
  assert.ok(res.reasons.includes('box-baseline-explains-all'));
  assert.equal(res.stats.truncated, false);
  assertCompactResultShape(res);
});

test('45B-locate-03: 照片多出前景 → 缺件候选锚点含真实父件与真实 snapPart 凸点索引，多视角支持排序', () => {
  const base = deckBase();
  const truth = deckWithMissing({ part: '3005', stud: 10 });
  const res = locateStructure(base, CATALOG, makeViews(base, truth));
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.equal(res.hints.removeIds.length, 0);
  assert.equal(res.hints.groups.length, 0);
  assert.ok(res.hints.anchors.length > 0);
  const hit = res.hints.anchors.find((a) => a.parentId === 'deck' && a.stud === 10);
  assert.ok(hit, `缺少真实锚点 deck/stud10：${JSON.stringify(res.hints.anchors)}`);
  assert.ok(hit.support >= 2, `真实锚点至少两个独立组支持，实际 ${hit.support}`);
  for (const a of res.hints.anchors) {
    assert.deepEqual(Object.keys(a).sort(), ['parentId', 'stud', 'support']);
    assert.equal(typeof a.parentId, 'string');
    assert.ok(Number.isInteger(a.stud) && a.stud >= 0);
    assert.ok(Number.isInteger(a.support) && a.support >= 1);
    assert.ok(a.support <= res.stats.independentViewGroups);
  }
  for (let i = 1; i < res.hints.anchors.length; i += 1) {
    assert.ok(res.hints.anchors[i - 1].support >= res.hints.anchors[i].support, '锚点按支持数降序');
  }
  // 真实 snapPart 索引有效性：拿目录真实凸点对该索引做 snapPart 必须成功。
  const deck = base.parts.find((p) => p.id === 'deck');
  const conn = partConnectors(deck, CATALOG.parts['3031']);
  assert.ok(hit.stud < conn.studs.length);
  const probe = { id: '__probe_test__', part: '3005', color: 4, at: [0, 0, 0], rot: 0 };
  const snapped = snapPart(deck, CATALOG.parts['3031'], hit.stud, probe, CATALOG.parts['3005'], 0);
  assert.ok(Array.isArray(snapped.at) && snapped.at.length === 3);
  assert.equal(res.stats.engine, 'fine');
  assert.equal(res.stats.truncated, false);
  assertCompactResultShape(res);
});

test('45B-locate-04: 模型多出前景 → removeIds 归因可疑多件；相邻重拼 groups 含单件与相邻二元组', () => {
  const base = adjacentExtraBase();
  const truth = deckOnlyTruth();
  const res = locateStructure(base, CATALOG, makeViews(base, truth));
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.ok(res.hints.removeIds.includes('x'));
  assert.ok(res.hints.removeIds.includes('y'));
  const groupsText = res.hints.groups.map((g) => g.join('+'));
  assert.ok(groupsText.includes('x+y'), `相邻可疑件应形成二元组：${JSON.stringify(res.hints.groups)}`);
  assert.ok(groupsText.includes('x') && groupsText.includes('y'), '单件重拼组也应存在');
  for (const g of res.hints.groups) {
    assert.ok(Array.isArray(g) && g.length >= 1 && g.length <= 2);
    assert.ok(g.every((id) => typeof id === 'string'));
  }
  assert.equal(res.stats.engine, 'fine');
  assert.equal(res.stats.truncated, false);
  assertCompactResultShape(res);
});

test('45B-locate-05: 单件多余 → removeIds 与单件 group 精确归因', () => {
  const base = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'x', on: 'deck', stud: 14, step: 2 }],
  ]);
  const truth = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
  ]);
  const res = locateStructure(base, CATALOG, makeViews(base, truth));
  assert.equal(res.ok, true);
  assert.deepEqual(res.hints.removeIds, ['x']);
  assert.deepEqual(res.hints.groups, [['x']]);
  // 重拼锚点来自嫌疑件真实 snap：deck 的 stud 14，支持数同嫌疑件（>=2 组）
  const anchor = res.hints.anchors.find((a) => a.parentId === 'deck' && a.stud === 14);
  assert.ok(anchor && anchor.support >= 2, `应保留嫌疑件真实重拼锚点：${JSON.stringify(res.hints.anchors)}`);
  assertCompactResultShape(res);
});

test('45B-locate-06: 混合残差（模型多出 + 照片多出）→ 同时给 removeIds / groups / 锚点（拆解重拼）', () => {
  // baseline 的 2x2 砖 x 放在 deck stud10；照片真值把它换到 stud9（同为 2x2，局部重叠）。
  const base = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3003', 4, { id: 'x', on: 'deck', stud: 10, step: 2 }],
  ]);
  const truth = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3003', 4, { id: 'm', on: 'deck', stud: 9, step: 2 }],
  ]);
  const res = locateStructure(base, CATALOG, makeViews(base, truth));
  assert.equal(res.ok, true);
  assert.ok(res.stats.residual.missingPixels > 0, '应有照片多出前景');
  assert.ok(res.stats.residual.surplusPixels > 0, '应有模型多出前景');
  assert.ok(res.hints.removeIds.includes('x'));
  assert.ok(res.hints.groups.some((g) => g.length === 1 && g[0] === 'x'));
  assert.ok(res.hints.anchors.length > 0, '混合残差必须同时给重拼/缺件锚点');
  // x 的真实 snap 锚点（deck stud10）应保留为有证据的重拼锚点
  assert.ok(res.hints.anchors.some((a) => a.parentId === 'deck' && a.stud === 10 && a.support >= 2));
  assertCompactResultShape(res);
});

test('45B-locate-07: 单视角 / 重复 SHA / 重复方向 → 支持数按独立组，单组不冒充多组', () => {
  const base = deckBase();
  const truth = deckWithMissing({ part: '3005', stud: 10 });

  // 单视角（选一个确实能看到缺件的方位 az=90）
  const single = locateStructure(base, CATALOG, makeViews(base, truth, [90]));
  assert.equal(single.ok, true);
  assert.equal(single.stats.independentViewGroups, 1);
  assert.ok(single.reasons.includes('insufficient-independent-views'));
  assert.ok(single.hints.anchors.length > 0);
  assert.ok(single.hints.anchors.every((a) => a.support === 1), '单视角只能是单组支持');
  assert.equal(single.hints.removeIds.length, 0);

  // 重复 SHA（同 sha 两帧不同 photoId）→ 合并为一组，不加票
  const dupCtx = [
    makeContext(base, truth, { photoId: 'd1', az: 90, el: 8, shaTag: 'same-sha' }),
    makeContext(base, truth, { photoId: 'd2', az: 90, el: 8, shaTag: 'same-sha' }),
  ];
  const dup = locateStructure(base, CATALOG, dupCtx);
  assert.equal(dup.ok, true);
  assert.equal(dup.stats.independentViewGroups, 1);
  assert.equal(dup.stats.duplicateShaViews, 1);
  assert.ok(dup.hints.anchors.every((a) => a.support <= 1));

  // 近方向（az 90 vs 100，≤20°）不同 SHA 也合并为同一独立组
  const nearDir = [
    makeContext(base, truth, { photoId: 'n1', az: 90, el: 8 }),
    makeContext(base, truth, { photoId: 'n2', az: 100, el: 8 }),
  ];
  const near = locateStructure(base, CATALOG, nearDir);
  assert.equal(near.ok, true);
  assert.equal(near.stats.independentViewGroups, 1);
  assert.ok(near.hints.anchors.every((a) => a.support <= 1));
});

test('45B-locate-08: options.truncated 传播；非法 options 失败关闭', () => {
  const base = deckBase();
  const truth = deckWithMissing({ part: '3005', stud: 10 });
  const trunc = locateStructure(base, CATALOG, makeViews(base, truth), { truncated: true });
  assert.equal(trunc.ok, true);
  assert.equal(trunc.truncated, true);
  assert.equal(trunc.stats.truncated, true);
  assert.ok(trunc.reasons.includes('input-truncated'));
  assertCompactResultShape(trunc);

  for (const bad of ['yes', 1, [], null]) {
    const res = locateStructure(base, CATALOG, makeViews(base, truth), { truncated: bad });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === 'invalid-options'));
    assert.deepEqual(res.hints, { anchors: [], removeIds: [], groups: [] });
  }
  const badTop = locateStructure(base, CATALOG, makeViews(base, truth), 'nope');
  assert.equal(badTop.ok, false);
  assert.deepEqual(badTop.hints, { anchors: [], removeIds: [], groups: [] });
});

test('45B-locate-09: 异常输入（畸形模型/目录/上下文）失败关闭且不误报', () => {
  const base = deckBase();
  const good = makeViews(base, base);
  const badCases = [
    ['model null', () => locateStructure(null, CATALOG, good)],
    ['model 无 parts', () => locateStructure({}, CATALOG, good)],
    ['catalog null', () => locateStructure(base, null, good)],
    ['catalog 空表', () => locateStructure(base, { parts: {} }, good)],
    ['contexts null', () => locateStructure(base, CATALOG, null)],
    ['contexts 非数组', () => locateStructure(base, CATALOG, 'bad')],
    ['contexts 元素非法', () => locateStructure(base, CATALOG, [{}])],
    ['contexts 重复 photoId', () => locateStructure(base, CATALOG, [good[0], { ...clone(good[0]) }])],
    ['context 坏 sha', () => {
      const bad = clone(good[0]);
      bad.frame.sha256 = 'zz';
      return locateStructure(base, CATALOG, [bad]);
    }],
    ['context registration owners 破坏', () => {
      const bad = clone(good[0]);
      bad.registration.owners = new Int32Array(bad.frame.w * bad.frame.h).fill(-1);
      return locateStructure(base, CATALOG, [bad]);
    }],
  ];
  for (const [label, run] of badCases) {
    const res = run();
    assert.equal(res.ok, false, label);
    assert.ok(res.errors.length > 0, label);
    assert.deepEqual(res.hints, { anchors: [], removeIds: [], groups: [] }, label);
    assert.equal(res.applied, 0, label);
    assert.equal(res.identityAccepted, false, label);
    assertCompactResultShape(res);
  }
});

test('45B-locate-10: 空上下文 / 全降级上下文 → 无证据空数组，不报错', () => {
  const base = deckBase();
  const empty = locateStructure(base, CATALOG, []);
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.hints, { anchors: [], removeIds: [], groups: [] });
  assert.ok(empty.reasons.includes('no-usable-views'));
  assert.equal(empty.stats.usableViews, 0);

  const degraded = makeViews(base, base, [0, 90]).map((ctx) => {
    const c = structuredClone(ctx);
    c.frame.degraded = true;
    return c;
  });
  const deg = locateStructure(base, CATALOG, degraded);
  assert.equal(deg.ok, true);
  assert.deepEqual(deg.hints, { anchors: [], removeIds: [], groups: [] });
  assert.equal(deg.stats.usableViews, 0);
  assertCompactResultShape(deg);
});

/* ───────────────────────── rankStructure ───────────────────────── */

test('45B-rank-01: 原子多件移除 → 唯一 review-candidate，按支持/净改善排序，regressed 候选不获奖', () => {
  const base = adjacentExtraBase();
  const truth = deckOnlyTruth();
  const ctx = makeViews(base, truth);
  const hx = { id: 'h_rem_x', kind: 'remove', removeIds: ['x'], addParts: [] };
  const hy = { id: 'h_rem_y', kind: 'remove', removeIds: ['y'], addParts: [] };
  const hxy = { id: 'h_rem_xy', kind: 'remove', removeIds: ['x', 'y'], addParts: [] };
  // 结构合法但会引入照片里没有的多余件 → 应明确回退、不获奖。
  const extraTruth = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'x', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'y', on: 'deck', stud: 1, step: 2 }],
    ['3004', 4, { id: 'z', on: 'deck', stud: 8, step: 3 }],
  ]);
  const zPart = extraTruth.parts.find((p) => p.id === 'z');
  const hExtra = { id: 'h_add_extra', kind: 'add', removeIds: [], addParts: [clone(zPart)] };
  const res = rankStructure(base, CATALOG, ctx, [hx, hy, hxy, hExtra]);
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.equal(res.decision, 'review-candidate');
  assert.equal(res.bestId, 'h_rem_xy');
  assert.deepEqual(res.reasons, ['unique-review-candidate']);
  assert.equal(res.truncated, false);
  const byId = new Map(res.ranked.map((r) => [r.id, r]));
  assert.ok(byId.get('h_rem_xy').support >= 2);
  assert.equal(byId.get('h_rem_xy').regress, 0);
  assert.ok(byId.get('h_rem_xy').netPixels > byId.get('h_rem_x').netPixels);
  assert.ok(byId.get('h_rem_xy').netPixels > byId.get('h_rem_y').netPixels);
  assert.ok(byId.get('h_add_extra').regress > 0);
  assert.equal(byId.get('h_add_extra').verdict, 'regressed');
  assert.equal(res.ranked[0].id, 'h_rem_xy');
  for (const row of res.ranked) {
    assert.equal(typeof row.score, 'number');
    assert.ok(Number.isInteger(row.support) && row.support >= 0);
    assert.ok(Number.isInteger(row.regress) && row.regress >= 0);
    assert.equal(typeof row.netPixels, 'number');
    assert.ok(Array.isArray(row.views));
    assert.ok(Array.isArray(row.supportGroups));
  }
  assert.equal(res.stats.hypotheses, 4);
  assert.equal(res.stats.hypothesesEvaluated, 4);
  assert.equal(res.stats.engine, 'fine');
  assert.equal(res.stats.fineGeometryAvailable, true);
  assertCompactResultShape(res);
});

test('45B-rank-02: 混合残差拆解重拼 → rebuild 原子联合候选胜过单加/单删，成为唯一 review-candidate', () => {
  const base = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3003', 4, { id: 'x', on: 'deck', stud: 10, step: 2 }],
  ]);
  const truth = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3003', 4, { id: 'm', on: 'deck', stud: 9, step: 2 }],
  ]);
  const mPart = truth.parts.find((p) => p.id === 'm');
  const ctx = makeViews(base, truth);
  const hRebuild = { id: 'h_rebuild', kind: 'rebuild', removeIds: ['x'], addParts: [clone(mPart)] };
  const hRemove = { id: 'h_remove', kind: 'remove', removeIds: ['x'], addParts: [] };
  const hAdd = { id: 'h_add', kind: 'add', removeIds: [], addParts: [clone(mPart)] };
  const res = rankStructure(base, CATALOG, ctx, [hRebuild, hRemove, hAdd]);
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'review-candidate');
  assert.equal(res.bestId, 'h_rebuild');
  const byId = new Map(res.ranked.map((r) => [r.id, r]));
  assert.equal(byId.get('h_rebuild').verdict, 'improved');
  assert.ok(byId.get('h_rebuild').support >= 3);
  assert.equal(byId.get('h_rebuild').regress, 0);
  assert.ok(byId.get('h_rebuild').netPixels > byId.get('h_add').netPixels);
  assert.equal(byId.get('h_remove').verdict, 'regressed');
  assert.ok(byId.get('h_remove').regress > 0);
  assert.equal(res.ranked[0].id, 'h_rebuild');
  assertCompactResultShape(res);
});

test('45B-rank-03: 精细轮廓优先：真实圆砖 3062b 胜过同盒 3005；方盒照片下同形候选保守 ambiguous', () => {
  const base = deckBase();
  const truthRound = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
    ['3062b', 4, { id: 'm', on: 'deck', stud: 10, step: 3 }],
  ]);
  const mRound = truthRound.parts.find((p) => p.id === 'm');
  const hRound = { id: 'h_round', kind: 'add', removeIds: [], addParts: [clone(mRound)] };
  const hBrick = { id: 'h_brick', kind: 'add', removeIds: [], addParts: [clone({ ...mRound, part: '3005' })] };

  // 真实精细照片：在大一点的取景框下，精细轮廓可区分圆砖 vs 方砖。
  const fineCtx = makeViews(base, truthRound, [45, 135, 225, 315], { w: 192, h: 192 });
  const fine = rankStructure(base, CATALOG, fineCtx, [hRound, hBrick]);
  assert.equal(fine.ok, true);
  assert.equal(fine.decision, 'review-candidate');
  assert.equal(fine.bestId, 'h_round');
  assert.equal(fine.stats.engine, 'fine');
  assert.equal(fine.stats.fineGeometryAvailable, true);

  // 方盒合成照片：3005 与 3062b 的 partBoxes 逐字节相同 → 不可区分，绝不凭方盒选边。
  const boxCtx = makeViews(base, truthRound, [0, 90, 180, 270], { source: 'box' });
  const box = rankStructure(base, CATALOG, boxCtx, [hRound, hBrick]);
  assert.equal(box.ok, true);
  assert.equal(box.decision, 'ambiguous');
  assert.equal(box.bestId, null);
  assert.ok(box.reasons.includes('indistinguishable-candidates'));
  const byId = new Map(box.ranked.map((r) => [r.id, r]));
  assert.deepEqual(byId.get('h_round').indistinguishableWith, ['h_brick']);
  assert.deepEqual(byId.get('h_brick').indistinguishableWith, ['h_round']);
  assert.ok(byId.get('h_round').reasons.includes('indistinguishable-geometry'));
  assert.equal(box.stats.engine, 'box');
  assertCompactResultShape(fine);
  assertCompactResultShape(box);
});

test('45B-rank-04: 正确基线下所有假设回退 → keep；无假设 → insufficient（不误报）', () => {
  const base = deckBase();
  const truth = deckWithMissing({ part: '3005', stud: 10 });
  const mPart = truth.parts.find((p) => p.id === 'm');
  const hAdd = { id: 'h_add', kind: 'add', removeIds: [], addParts: [clone(mPart)] };

  // 照片就是基线（无缺件）→ 加入 3005 造成多出前景（回退）
  const correctCtx = makeViews(base, base);
  const res = rankStructure(base, CATALOG, correctCtx, [hAdd]);
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'keep');
  assert.equal(res.bestId, null);
  assert.deepEqual(res.reasons, ['all-hypotheses-regressed']);
  assert.equal(res.ranked[0].verdict, 'regressed');
  assert.ok(res.ranked[0].regress > 0);

  const empty = rankStructure(base, CATALOG, correctCtx, []);
  assert.equal(empty.ok, true);
  assert.equal(empty.decision, 'insufficient');
  assert.equal(empty.bestId, null);
  assert.deepEqual(empty.reasons, ['no-hypotheses']);
  assert.deepEqual(empty.ranked, []);
  assert.equal(empty.stats.truncated, false);
  assertCompactResultShape(res);
  assertCompactResultShape(empty);
});

test('45B-rank-05: 不可区分（同几何不同 id）+ 近似并列 → ambiguous，bestId null', () => {
  const base = deckBase();
  const truth = deckWithMissing({ part: '3005', stud: 10 });
  const mPart = truth.parts.find((p) => p.id === 'm');
  const h1 = { id: 'h1', kind: 'add', removeIds: [], addParts: [clone(mPart)] };
  const h2 = { id: 'h2', kind: 'add', removeIds: [], addParts: [clone({ ...mPart, id: 'm2' })] };
  const res = rankStructure(base, CATALOG, makeViews(base, truth), [h1, h2]);
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'ambiguous');
  assert.equal(res.bestId, null);
  assert.ok(res.reasons.includes('indistinguishable-candidates'));
  const byId = new Map(res.ranked.map((r) => [r.id, r]));
  assert.equal(byId.get('h1').verdict, 'improved');
  assert.equal(byId.get('h2').verdict, 'improved');
  assert.deepEqual(byId.get('h1').indistinguishableWith, ['h2']);
  assert.deepEqual(byId.get('h2').indistinguishableWith, ['h1']);
  assert.ok(byId.get('h1').reasons.includes('indistinguishable-geometry'));
  assert.ok(byId.get('h1').reasons.includes('near-tie'));
  assert.ok(byId.get('h1').netPixels === byId.get('h2').netPixels);
  assertCompactResultShape(res);
});

test('45B-rank-06: 证据冲突（回退）不被忽略；混入冲突候选时只有明确占优者才唯一', () => {
  const base = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
  ]);
  const truth = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
  ]);
  // 冲突候选：删对 a，但在 stud6 多加了照片里没有的零件 → 有改善也有回退。
  const conflictTruth = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
    ['3004', 4, { id: 'c', on: 'deck', stud: 6, step: 2 }],
  ]);
  const cPart = conflictTruth.parts.find((p) => p.id === 'c');
  const ctx = makeViews(base, truth);
  const hGood = { id: 'h_remove_a', kind: 'remove', removeIds: ['a'], addParts: [] };
  const hConflict = { id: 'h_conflict', kind: 'rebuild', removeIds: ['a'], addParts: [clone(cPart)] };

  // 单独冲突候选：回退直方一票否决 → 全部 regressed → keep（非唯一推荐）
  const conflictOnly = rankStructure(base, CATALOG, ctx, [hConflict]);
  assert.equal(conflictOnly.ok, true);
  assert.equal(conflictOnly.decision, 'keep');
  assert.equal(conflictOnly.bestId, null);
  assert.ok(conflictOnly.ranked[0].regress > 0);
  assert.equal(conflictOnly.ranked[0].verdict, 'regressed');

  // 混入明确占优的正确移除：仍是唯一 review-candidate，但冲突候选保留在榜并标 regressed
  const mixed = rankStructure(base, CATALOG, ctx, [hGood, hConflict]);
  assert.equal(mixed.ok, true);
  assert.equal(mixed.decision, 'review-candidate');
  assert.equal(mixed.bestId, 'h_remove_a');
  const byId = new Map(mixed.ranked.map((r) => [r.id, r]));
  assert.equal(byId.get('h_conflict').verdict, 'regressed');
  assert.ok(byId.get('h_conflict').regress > 0);
  assert.ok(byId.get('h_remove_a').netPixels > 0);
  assertCompactResultShape(mixed);
});

test('45B-rank-07: 裁切（越出固定取景框）候选保守否决；单视角/重复方向不产生唯一', () => {
  const base = deckBase();
  const truth = deckWithMissing({ part: '3005', stud: 10 });
  const mPart = truth.parts.find((p) => p.id === 'm');
  const hAdd = { id: 'h_add', kind: 'add', removeIds: [], addParts: [clone(mPart)] };
  const far = { id: 'far', part: '3004', color: 4, at: [20, 0, 20], rot: 0, up: '+y' };
  const hFar = { id: 'h_far', kind: 'add', removeIds: [], addParts: [far] };

  const clipOnly = rankStructure(base, CATALOG, makeViews(base, truth), [hFar]);
  assert.equal(clipOnly.ok, true);
  assert.notEqual(clipOnly.decision, 'review-candidate');
  assert.equal(clipOnly.bestId, null);
  assert.equal(clipOnly.ranked[0].verdict, 'regressed');
  assert.ok(clipOnly.ranked[0].reasons.includes('clipped-evidence')
    || clipOnly.ranked[0].reasons.includes('candidate-clipped-off-canvas'));

  // 正确的 h_add 与越界 h_far 同榜：h_add 仍可唯一，h_far 被裁切否决
  const withBoth = rankStructure(base, CATALOG, makeViews(base, truth), [hAdd, hFar]);
  assert.equal(withBoth.ok, true);
  assert.equal(withBoth.decision, 'review-candidate');
  assert.equal(withBoth.bestId, 'h_add');
  const farRow = withBoth.ranked.find((r) => r.id === 'h_far');
  assert.notEqual(farRow.verdict, 'improved');

  // 单视角：支持组仅 1，不足 44 的 2 组门槛 → insufficient
  const single = rankStructure(base, CATALOG, makeViews(base, truth, [90]), [hAdd]);
  assert.equal(single.ok, true);
  assert.equal(single.decision, 'insufficient');
  assert.equal(single.bestId, null);
  assert.ok(single.reasons.includes('insufficient-independent-views'));
  assert.equal(single.ranked[0].support, 1);
  assert.notEqual(single.ranked[0].verdict, 'improved');

  // 3 重复 SHA + 一个看不见的方位：支持组仍为 1 → 不得刷票成唯一
  const dupCtx = [
    makeContext(base, truth, { photoId: 'd1', az: 90, el: 8, shaTag: 'same' }),
    makeContext(base, truth, { photoId: 'd2', az: 90, el: 8, shaTag: 'same' }),
    makeContext(base, truth, { photoId: 'd3', az: 90, el: 8, shaTag: 'same' }),
    makeContext(base, truth, { photoId: 'z0', az: 0, el: 8 }),
  ];
  const dup = rankStructure(base, CATALOG, dupCtx, [hAdd]);
  assert.equal(dup.ok, true);
  assert.equal(dup.stats.independentViewGroups, 2);
  assert.equal(dup.stats.duplicateShaViews, 2);
  assert.equal(dup.decision, 'insufficient');
  assert.equal(dup.bestId, null);
  assert.equal(dup.ranked[0].support, 1);
  assert.ok(dup.reasons.includes('duplicate-or-coincident-views-collapsed'));
  assertCompactResultShape(withBoth);
  assertCompactResultShape(dup);
});

test('45B-rank-08: options.truncated 禁止唯一；空上下文/全降级保守 insufficient', () => {
  const base = adjacentExtraBase();
  const truth = deckOnlyTruth();
  const hxy = { id: 'h_rem_xy', kind: 'remove', removeIds: ['x', 'y'], addParts: [] };
  const ctx = makeViews(base, truth);
  const trunc = rankStructure(base, CATALOG, ctx, [hxy], { truncated: true });
  assert.equal(trunc.ok, true);
  assert.equal(trunc.truncated, true);
  assert.equal(trunc.stats.truncated, true);
  assert.equal(trunc.decision, 'ambiguous');
  assert.equal(trunc.bestId, null);
  assert.deepEqual(trunc.reasons, ['truncated-pruning']);
  assert.equal(trunc.ranked[0].verdict, 'improved');
  assert.ok(trunc.ranked[0].reasons.includes('truncated-pruning'));
  assertCompactResultShape(trunc);

  const noCtx = rankStructure(base, CATALOG, [], [hxy]);
  assert.equal(noCtx.ok, true);
  assert.equal(noCtx.decision, 'insufficient');
  assert.equal(noCtx.bestId, null);
  assert.ok(noCtx.reasons.includes('no-usable-views'));
  assert.equal(noCtx.ranked.length, 1);
  assert.equal(noCtx.ranked[0].support, 0);
  assert.equal(noCtx.ranked[0].verdict, 'inconclusive');
  assert.ok(!noCtx.ranked[0].reasons.includes('indistinguishable-from-baseline'));

  const degraded = makeViews(base, truth).map((c) => {
    const d = structuredClone(c);
    d.frame.degraded = true;
    return d;
  });
  const deg = rankStructure(base, CATALOG, degraded, [hxy]);
  assert.equal(deg.ok, true);
  assert.equal(deg.decision, 'insufficient');
  assert.equal(deg.bestId, null);
  assert.equal(deg.stats.usableViews, 0);
  assertCompactResultShape(deg);
});

test('45B-rank-09: 异常输入/畸形候选一律失败关闭（ok:false、ranked 空、不误报）', () => {
  const base = adjacentExtraBase();
  const truth = deckOnlyTruth();
  const ctx = makeViews(base, truth);
  const good = { id: 'h_good', kind: 'remove', removeIds: ['x'], addParts: [] };
  const badCases = [
    ['model null', () => rankStructure(null, CATALOG, ctx, [good])],
    ['catalog null', () => rankStructure(base, null, ctx, [good])],
    ['contexts null', () => rankStructure(base, CATALOG, null, [good])],
    ['hypotheses null', () => rankStructure(base, CATALOG, ctx, null)],
    ['hypotheses 元素 null', () => rankStructure(base, CATALOG, ctx, [null])],
    ['假设 id 为空', () => rankStructure(base, CATALOG, ctx, [{ id: '', removeIds: ['x'], addParts: [] }])],
    ['假设 id 重复', () => rankStructure(base, CATALOG, ctx, [good, { ...good }])],
    ['kind 非法', () => rankStructure(base, CATALOG, ctx, [{ id: 'k', kind: 'rename', removeIds: ['x'], addParts: [] }])],
    ['removeIds 未知实例', () => rankStructure(base, CATALOG, ctx, [{ id: 'u', removeIds: ['ghost'], addParts: [] }])],
    ['removeIds 重复', () => rankStructure(base, CATALOG, ctx, [{ id: 'd', removeIds: ['x', 'x'], addParts: [] }])],
    ['removeIds 非数组', () => rankStructure(base, CATALOG, ctx, [{ id: 'r', removeIds: 'x', addParts: [] }])],
    ['无改动 no-op', () => rankStructure(base, CATALOG, ctx, [{ id: 'noop', removeIds: [], addParts: [] }])],
    ['新增件与保留件 id 冲突', () => rankStructure(base, CATALOG, ctx, [{
      id: 'dup', removeIds: ['x'], addParts: [{ id: 'deck', part: '3004', color: 4, at: [0, 1, 0], rot: 0 }],
    }])],
    ['新增件未知件号', () => rankStructure(base, CATALOG, ctx, [{
      id: 'unk', removeIds: ['x'], addParts: [{ id: 'r1', part: '99999', color: 4, at: [0, 1, 0], rot: 0 }],
    }])],
    ['新增件非法 at', () => rankStructure(base, CATALOG, ctx, [{
      id: 'badat', removeIds: ['x'], addParts: [{ id: 'r1', part: '3004', color: 4, at: [0, 1], rot: 0 }],
    }])],
    ['新增件非法 rot', () => rankStructure(base, CATALOG, ctx, [{
      id: 'badrot', removeIds: ['x'], addParts: [{ id: 'r1', part: '3004', color: 4, at: [0, 1, 0], rot: 45 }],
    }])],
    ['新增件非法 snap 引用', () => rankStructure(base, CATALOG, ctx, [{
      id: 'badsnap', removeIds: ['x'], addParts: [{ id: 'r1', part: '3004', color: 4, at: [0, 1, 0], rot: 0, snap: { on: 'ghost' } }],
    }])],
    ['新增件 snap 指向自身', () => rankStructure(base, CATALOG, ctx, [{
      id: 'selfsnap', removeIds: ['x'], addParts: [{ id: 'r1', part: '3004', color: 4, at: [0, 1, 0], rot: 0, snap: { on: 'r1' } }],
    }])],
    ['删掉父件留下悬空子件', () => rankStructure(base, CATALOG, ctx, [{
      id: 'dangling', removeIds: ['deck'], addParts: [],
    }])],
    ['options.truncated 非布尔', () => rankStructure(base, CATALOG, ctx, [good], { truncated: 1 })],
    ['options 非对象', () => rankStructure(base, CATALOG, ctx, [good], 'bad')],
    ['超过候选上限', () => rankStructure(base, CATALOG, ctx,
      Array.from({ length: STRUCTURE_EVIDENCE_THRESHOLDS.maxHypotheses + 1 }, (_, i) => ({
        id: `h${i}`, removeIds: ['x'], addParts: [],
      })))],
  ];
  for (const [label, run] of badCases) {
    let res;
    assert.doesNotThrow(() => { res = run(); }, label);
    assert.equal(res.ok, false, label);
    assert.equal(res.decision, 'insufficient', label);
    assert.equal(res.bestId, null, label);
    assert.deepEqual(res.ranked, [], label);
    assert.ok(res.errors.length > 0, label);
    assert.equal(res.applied, 0, label);
    assert.equal(res.identityAccepted, false, label);
    assertCompactResultShape(res);
  }
});

/* ───────────────────────── determinism / immutability / contract ───────────────────────── */

test('45B-contract-01: 输出契约、可重复、输入不变、无缓冲/路径', () => {
  const base = deckBase();
  const truth = deckWithMissing({ part: '3005', stud: 10 });
  const ctx = makeViews(base, truth);
  const mPart = truth.parts.find((p) => p.id === 'm');
  const hyps = [
    { id: 'h_add', kind: 'add', removeIds: [], addParts: [clone(mPart)] },
    { id: 'h_rm', kind: 'remove', removeIds: ['a'], addParts: [] },
  ];
  const before = JSON.stringify({ base, truth, hyps });
  const loc1 = locateStructure(base, CATALOG, ctx);
  const loc2 = locateStructure(base, CATALOG, ctx);
  assert.deepEqual(loc1, loc2, 'locateStructure 同输入逐字一致');
  const rank1 = rankStructure(base, CATALOG, ctx, hyps);
  const rank2 = rankStructure(base, CATALOG, ctx, hyps);
  assert.deepEqual(rank1, rank2, 'rankStructure 同输入逐字一致');
  assert.equal(JSON.stringify({ base, truth, hyps }), before, '输入不得被修改');

  assert.equal(loc1.format, STRUCTURE_EVIDENCE_FORMAT);
  assert.equal(loc1.version, STRUCTURE_EVIDENCE_VERSION);
  assert.ok(Array.isArray(loc1.errors) && Array.isArray(loc1.warnings));
  assert.equal(typeof loc1.stats.truncated, 'boolean');
  assert.equal(typeof loc1.ok, 'boolean');
  assert.ok(Array.isArray(loc1.hints.anchors) && Array.isArray(loc1.hints.removeIds) && Array.isArray(loc1.hints.groups));

  assert.equal(rank1.format, STRUCTURE_EVIDENCE_FORMAT);
  assert.equal(rank1.version, STRUCTURE_EVIDENCE_VERSION);
  assert.ok(['review-candidate', 'ambiguous', 'insufficient', 'keep'].includes(rank1.decision));
  assert.ok(rank1.bestId === null || typeof rank1.bestId === 'string');
  assert.equal(typeof rank1.stats.truncated, 'boolean');
  assert.ok(Array.isArray(rank1.ranked));
  for (const row of rank1.ranked) {
    assert.ok(['support', 'regress', 'netPixels', 'score', 'verdict', 'reasons'].every((k) => k in row));
  }
  assertCompactResultShape(loc1);
  assertCompactResultShape(rank1);
});

test('45B-locate-11: 大范围候选触发探针预算截断 → 如实披露 truncated/omitted，仍给出已核验锚点', () => {
  const base = makeModel([['3028', 1, { id: 'deck', at: [0, 0, 0], step: 1 }]]);   // 12x6 plate
  const truth = makeModel([
    ['3028', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3005', 4, { id: 'm', on: 'deck', stud: 20, step: 2 }],
  ]);
  const ctx = [45, 135, 225, 315].map((az, i) => makeContext(base, truth, {
    photoId: `big${i}`, az, el: 10, w: 128, h: 128,
  }));
  const res = locateStructure(base, CATALOG, ctx);
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true);
  assert.equal(res.stats.truncated, true);
  assert.ok(res.warnings.some((w) => w.code === 'anchor-search-truncated'));
  assert.ok(res.stats.omitted.anchorCandidates > 0 || res.stats.omitted.probeTrials > 0);
  assert.ok(res.hints.anchors.some((a) => a.parentId === 'deck' && a.stud === 20 && a.support >= 2));
  assert.ok(res.reasons.includes('evidence-truncated'));
  for (const a of res.hints.anchors) assert.ok(a.support <= res.stats.independentViewGroups);
  assertCompactResultShape(res);
});

test('45B-roll-01: 配准带滚转角的上下文仍按同一固定基准相机定位与排序（不重拟合）', () => {
  const base = deckBase();
  const truth = deckWithMissing({ part: '3005', stud: 10 });
  const transform = { scale: 0.85, dx: 8, dy: 8, roll: 8 };
  const ctx = [90, 180, 270].map((az, i) => makeContext(base, truth, {
    photoId: `roll${i}`, az, el: 8, roll: 8, transform,
  }));
  const loc = locateStructure(base, CATALOG, ctx);
  assert.equal(loc.ok, true);
  assert.equal(loc.stats.engine, 'fine');
  assert.ok(loc.hints.anchors.some((a) => a.parentId === 'deck' && a.stud === 10 && a.support >= 2));

  const mPart = truth.parts.find((p) => p.id === 'm');
  const hAdd = { id: 'h_add', kind: 'add', removeIds: [], addParts: [clone(mPart)] };
  const rank = rankStructure(base, CATALOG, ctx, [hAdd]);
  assert.equal(rank.ok, true);
  assert.equal(rank.decision, 'review-candidate');
  assert.equal(rank.bestId, 'h_add');
  assert.equal(rank.ranked[0].support, 3);
  assertCompactResultShape(loc);
  assertCompactResultShape(rank);
});

test('45B-rank-10: 重用被删实例 id 的原子替换可回放；单条多组改善假设可成为 review-candidate', () => {
  const base = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3003', 4, { id: 'x', on: 'deck', stud: 10, step: 2 }],
  ]);
  const truth = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3003', 4, { id: 'm', on: 'deck', stud: 9, step: 2 }],
  ]);
  const mPart = truth.parts.find((p) => p.id === 'm');
  const ctx = [90, 180, 270].map((az, i) => makeContext(base, truth, { photoId: `same${i}`, az, el: 8 }));
  const h = { id: 'h_same_id', kind: 'rebuild', removeIds: ['x'], addParts: [{ ...clone(mPart), id: 'x' }] };
  const res = rankStructure(base, CATALOG, ctx, [h]);
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.equal(res.decision, 'review-candidate');
  assert.equal(res.bestId, 'h_same_id');
  assert.ok(res.ranked[0].support >= 2);
  assert.equal(res.ranked[0].regress, 0);
  assert.ok(res.ranked[0].reasons.includes('multi-view-geometric-gain'));
  assertCompactResultShape(res);
});

/* ───────────────────────── neutral-equivalence proof (45H) ───────────────────────── */

// 沿视角深度平移的物体在 el=0 的正交投影下轮廓逐字节不可见（az 0°/180° 深度轴为 z），
// 在 az 90°/270° 则真实可见 → 用于构造“逐字节全等中性组”与“同净改善但像素不同”对照。
const DECK_ONLY = [['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }]];
const NEUTRAL_WIDE_OPTS = { el: 0, w: 108, h: 108, transform: { scale: 0.8, dx: 8, dy: 8, roll: 0 } };

test('45H-neutral-01: 真实精细投影逐视角逐字节全等中性组 → 可行正例唯一 review-candidate', () => {
  const base = makeModel(DECK_ONLY);
  const truth = makeModel([...DECK_ONLY, ['3005', 4, { id: 'p', on: 'deck', stud: 3, step: 3 }]]);
  const other = makeModel([...DECK_ONLY, ['3004', 4, { id: 'p', on: 'deck', stud: 3, step: 3, rot: 90 }]]);
  const pA = truth.parts.find((p) => p.id === 'p');
  const pB = other.parts.find((p) => p.id === 'p');
  const ctx = makeViews(base, truth, [0, 90, 180, 270], { el: 0 });
  const res = rankStructure(base, CATALOG, ctx, [
    { id: 'h_add_1x1', kind: 'add', removeIds: [], addParts: [clone(pA)] },
    { id: 'h_add_1x2_depth', kind: 'add', removeIds: [], addParts: [clone(pB)] },
  ]);
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'review-candidate');
  assert.equal(res.bestId, 'h_add_1x1');
  assert.equal(res.stats.engine, 'fine');
  assert.equal(res.stats.fineGeometryAvailable, true);
  const byId = new Map(res.ranked.map((r) => [r.id, r]));
  const a = byId.get('h_add_1x1');
  const b = byId.get('h_add_1x2_depth');
  assert.equal(a.verdict, 'improved');
  assert.equal(b.verdict, 'improved'); // 需在 2 个独立组支持才 improved
  assert.equal(a.support, 4);
  assert.equal(b.support, 2);
  assert.equal(b.regress, 0);
  assert.deepEqual(a.supportGroups, [1, 2, 3, 4]);
  assert.equal(b.supportGroups.length, 2);
  // 双方共同支持组（az 0°/180°，沿深度平移不可见）逐视角 delta/误差完全相等 → 中性组
  const bGroups = new Set(b.supportGroups);
  const tieGroups = a.supportGroups.filter((g) => bGroups.has(g));
  assert.equal(tieGroups.length, 2);
  const aViewsBy = new Map(a.views.map((v) => [v.photoId, v]));
  for (const v of b.views) {
    if (!bGroups.has(v.independenceGroup)) continue;
    const av = aViewsBy.get(v.photoId);
    assert.ok(av);
    assert.equal(v.verdict, 'support');
    assert.equal(av.verdict, 'support');
    assert.equal(v.clipped, false);
    assert.equal(av.clipped, false);
    assert.equal(v.netPixels, av.netPixels);
    assert.equal(v.beforeError, av.beforeError);
    assert.equal(v.afterError, av.afterError);
  }
  // 其余 2 个独立组是真实区分组：逐组领先 >=8px、总领先 >=16px（中性组不计区分票）
  const disc = a.supportGroups.filter((g) => !bGroups.has(g));
  assert.equal(disc.length, 2);
  for (const g of disc) {
    const av = a.views.find((v) => v.independenceGroup === g);
    const bv = b.views.find((v) => v.independenceGroup === g);
    assert.ok(av.netPixels - bv.netPixels >= STRUCTURE_EVIDENCE_THRESHOLDS.minGroupDeltaMargin);
  }
  assert.ok(a.netPixels - b.netPixels >= STRUCTURE_EVIDENCE_THRESHOLDS.minTotalDeltaMargin);
  assert.equal(res.ranked[0].id, 'h_add_1x1');
  assertCompactResultShape(res);
});

test('45H-neutral-02: 相同净改善但 warped 掩膜像素不同 → 中性组不豁免，保守 ambiguous', () => {
  const base = makeModel(DECK_ONLY);
  const truth = makeModel([
    ...DECK_ONLY,
    ['3005', 4, { id: 'p1', on: 'deck', stud: 3, step: 3 }],          // x0..1, z3..4
    ['3004', 4, { id: 'p2', on: 'deck', stud: 11, step: 3, rot: 90 }], // x2..3, z2..4
  ]);
  const p1 = truth.parts.find((p) => p.id === 'p1');
  const p2 = truth.parts.find((p) => p.id === 'p2');
  const ctx = makeViews(base, truth, [0, 90, 180, 270], NEUTRAL_WIDE_OPTS);
  const res = rankStructure(base, CATALOG, ctx, [
    { id: 'h_add_p1', kind: 'add', removeIds: [], addParts: [clone(p1)] },
    { id: 'h_add_p2', kind: 'add', removeIds: [], addParts: [clone(p2)] },
  ]);
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'ambiguous');
  assert.equal(res.bestId, null);
  assert.ok(res.reasons.includes('no-unique-winner'));
  const byId = new Map(res.ranked.map((r) => [r.id, r]));
  const a = byId.get('h_add_p1');
  const b = byId.get('h_add_p2');
  assert.equal(a.verdict, 'improved');
  assert.equal(b.verdict, 'improved');
  assert.equal(a.support, 4);
  assert.equal(b.support, 4);
  // 沿 x 的两个视图组：净改善/误差数值完全相等（delta 相同），但掩膜像素位于不同 x 列（字节不同）。
  // 摘要预筛不相等 + 私有 tracker 的逐字节 classId 不相同 → 不得当 44E 中性组豁免。
  let equalDeltaViews = 0;
  for (const v of b.views) {
    const av = a.views.find((x) => x.photoId === v.photoId);
    assert.ok(av);
    if (v.verdict === 'support' && av.verdict === 'support' && v.netPixels === av.netPixels) {
      assert.equal(v.beforeError, av.beforeError);
      assert.equal(v.afterError, av.afterError);
      equalDeltaViews += 1;
    }
  }
  assert.equal(equalDeltaViews, 2);
  // h_add_p2 在另外 2 个独立组逐组领先 >=8px、总领先 >=16px；若把“delta 相等”误当逐字节等价，
  // h_add_p2 会被错误推为唯一 review-candidate。
  const bLeadGroups = new Set();
  for (const v of b.views) {
    const av = a.views.find((x) => x.photoId === v.photoId);
    if (v.netPixels - av.netPixels >= STRUCTURE_EVIDENCE_THRESHOLDS.minGroupDeltaMargin) {
      bLeadGroups.add(v.independenceGroup);
    }
  }
  assert.ok(bLeadGroups.size >= 2);
  assert.ok(b.netPixels - a.netPixels >= STRUCTURE_EVIDENCE_THRESHOLDS.minTotalDeltaMargin);
  // 像素不同 → 几何签名不同，不标 indistinguishable-geometry；但仍不得唯一推荐
  for (const row of res.ranked) {
    assert.ok(!row.reasons.includes('indistinguishable-geometry'));
  }
  assertCompactResultShape(res);
});

test('45H-neutral-03: 仅方盒（无真实精细逐字节证明）与 JSON 伪造证明字段均保守拒绝中性组豁免', () => {
  const base = makeModel(DECK_ONLY);
  const truth = makeModel([...DECK_ONLY, ['3005', 4, { id: 'p', on: 'deck', stud: 3, step: 3 }]]);
  const other = makeModel([...DECK_ONLY, ['3004', 4, { id: 'p', on: 'deck', stud: 3, step: 3, rot: 90 }]]);
  const pA = truth.parts.find((p) => p.id === 'p');
  const pB = other.parts.find((p) => p.id === 'p');
  const ctx = makeViews(base, truth, [0, 90, 180, 270], { el: 0, source: 'box' });
  const forgedHyp = (id, part) => ({
    id,
    kind: 'add',
    removeIds: [],
    addParts: [{
      ...clone(part),
      maskClassId: 1,
      maskEquivalence: { classId: 1, photoId: 'forged' },
    }],
    fineProof: true,
    proofByPhotoId: { forged: { classId: 1, group: 1 } },
    maskHashes: ['deadbeef:1'],
  });
  const plain = rankStructure(base, CATALOG, ctx, [
    { id: 'h_add_1x1', kind: 'add', removeIds: [], addParts: [clone(pA)] },
    { id: 'h_add_1x2_depth', kind: 'add', removeIds: [], addParts: [clone(pB)] },
  ]);
  const forged = rankStructure(base, CATALOG, ctx, [
    forgedHyp('h_add_1x1', pA),
    forgedHyp('h_add_1x2_depth', pB),
  ]);
  for (const res of [plain, forged]) {
    assert.equal(res.ok, true);
    assert.equal(res.stats.engine, 'box');
    assert.equal(res.stats.fineGeometryAvailable, true);
    assert.equal(res.decision, 'ambiguous');
    assert.equal(res.bestId, null);
    const byId = new Map(res.ranked.map((r) => [r.id, r]));
    assert.equal(byId.get('h_add_1x1').verdict, 'improved');
    assert.equal(byId.get('h_add_1x2_depth').verdict, 'improved');
    assert.equal(byId.get('h_add_1x2_depth').support, 2);
    assert.equal(byId.get('h_add_1x2_depth').regress, 0);
    assertCompactResultShape(res);
  }
  assert.deepEqual(
    forged.ranked.map((r) => [r.id, r.verdict, r.netPixels, r.support]),
    plain.ranked.map((r) => [r.id, r.verdict, r.netPixels, r.support]),
    'JSON 伪造证明字段不得改变排名/决策',
  );
});
