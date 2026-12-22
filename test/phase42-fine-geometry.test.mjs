/**
 * Phase 42B 自包含测试：`compareFinePartEvidence` 精细 LDraw 三角面几何证据。
 *
 * 全部使用**仓库内真实合并目录 + 官方本地 DAT 实体三角面**（3001/3003/3005/3024/
 * 3039/3062b 等），不联网、不装依赖、不写盘、不修改输入。照片掩膜由真实几何在固定
 * 基准相机下合成（与 41A hypothesis-evidence 测试同构），registration.owners 由方盒
 * 基准投影逐像素复现，确保 prepareContexts 通过 provenance 校验。
 *
 * 覆盖：
 *   F01 曲面侧凸点 vs 同盒方盒：3005(brick) 与 3062b(round) 的 partBoxes 逐字节相同，
 *       方盒评分明确 indistinguishable；精细证据以可复核数字支持真实圆件。
 *   F02 斜面方向：3003(brick) vs 3039(slope) 同占地，精细轮廓与方盒台阶轮廓面积不同，
 *       精细证据支持真实斜面。
 *   F03 遮挡：被完全遮挡的目标改动不产生支持票，可见角度才产生支持票。
 *   F04 确定性 / 输入不变 / 紧凑输出（无 TypedArray、无绝对路径、无原始帧）。
 *   F05 重复 SHA 与同向视角合并计票（独立组去重）。
 *   F06 缺 DAT / 预算截断 / 空候选 / 空上下文 —— 可观测且 available=false。
 *   F07 防裁切：目标移出画面 → clipped，一票否决支持。
 *   F08 非法输入 fail-closed：改色 / 改 id / 不支持的静态斜装姿态。
 *   F09 注入 resolver 实测 DAT 子文件缺失：残缺几何显式 reason、不静默当完整、无路径泄露。
 *   F09b 顶层 DAT 引用缺失子文件的候选被跳过，不产生支持票。
 *   F09c 非法 DAT 行同样失败关闭，reason 通用、只带数字计数。
 *   F10 真实 11211/3023 侧装 up/rot/snot 世界变换与 localToWorld 对齐（非同一实现自验）。
 *   F11 预算不能经 options.thresholds 任意放大。
 *
 * 误差界限在 docs/phase42-fine-geometry.md 说明；本文件给出可复核的具体数字。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  compareFinePartEvidence,
  FINE_PART_EVIDENCE_FORMAT,
  FINE_PART_EVIDENCE_VERSION,
  FINE_PART_THRESHOLDS,
  FINE_PART_LIMITATIONS,
} from '../src/core/photos/fine-part-evidence.js';
import { createFineGeometryProvider, unsupportedPoseReasons, localToWorld } from '../src/core/photos/fine-part-geometry.js';
import { createResolver, buildPart, LDRAW_ROOTS } from '../src/ldraw/loader.mjs';
import { rasterizeFineView } from '../src/core/photos/fine-part-raster.js';
import { rankPartHypotheses } from '../src/core/photos/part-hypothesis-evidence.js';
import { mergeCatalogParts, partBoxes } from '../src/core/core.js';
import {
  createBaselineProjectionFrame,
  projectVisibleOwners,
  projectVisibleOwnersWithFrame,
} from '../src/core/repair/visibility.js';
import { REGISTER_PAD, buildWarpTransformStep } from '../src/core/photos/register-views.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CATALOG = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};
const clone = (v) => JSON.parse(JSON.stringify(v));
const sha64 = (tag) => createHash('sha256').update(String(tag)).digest('hex');

const model = (parts, name = 'phase42-fixture') => ({
  format: 'brickbuild', version: '0.2', meta: { name },
  parts,
  steps: parts.map((p, i) => ({ n: i + 1, title: `step ${i + 1}` })),
});
const part = (id, p, at = [0, 0, 0], rot = 0, up = '+y') => ({
  id, part: p, color: 1, at, rot, up, step: 1,
});
const change = (partId, after) => ({ partId, after: clone(after) });

/** 真实官方 DAT 是否存在（测试前置断言，防止目录变动后假阳性）。
 *  与生产同一解析根：LDRAW_ROOTS（catalog/ldraw-full 优先，catalog/ldraw 兜底），
 *  通过 loader 的 createResolver 判定，不假设未入库的全量镜像一定存在。 */
function assertRealDat(p) {
  const resolve = createResolver(LDRAW_ROOTS);
  assert.ok(resolve(`${p}.dat`), `缺真实 DAT: ${p}（LDRAW_ROOTS 中未解析到）`);
}

/**
 * 合成一对 {frame, registration}：照片 mask 来自 `truthModel` 的**精细三角面**投影
 * （经固定基准相机 + 已知相似变换），registration.owners 来自 `baselineModel` 的
 * **方盒**基准投影（逐像素复现，走 prepareContexts 的 provenance 校验）。
 */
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
  status = 'registered',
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
  const registration = status === 'registered'
    ? {
        photoId, sha256: hash, kind: frame.kind, w, h, status,
        pose: { az, el, roll: 0 }, transform: { ...transform },
        owners, ids: boxBase.ids.slice(),
      }
    : {
        photoId, sha256: hash, kind: frame.kind, w, h, status,
        pose: { az, el, roll: 0 }, transform: null,
        owners: new Int32Array(w * h).fill(-1), ids: [],
      };
  return { frame, registration };
}

function fineFilledArea(p, az, el, w = 96, h = 96) {
  assertRealDat(p.part);
  const provider = createFineGeometryProvider(CATALOG);
  const m = model([p]);
  const bf = createBaselineProjectionFrame(m, CATALOG, { az, el, w, h, pad: REGISTER_PAD });
  const wg = provider.worldTrianglesFor(p);
  const r = rasterizeFineView([{ id: p.id, triangles: wg.triangles }], bf, { allowExpand: false });
  return r.filled;
}

function boxFilledArea(p, az, el, w = 96, h = 96) {
  const m = model([p]);
  const r = projectVisibleOwners(m, CATALOG, { az, el, w, h, pad: REGISTER_PAD });
  let n = 0;
  for (const v of r.mask) n += v;
  return n;
}

function assertNoDenseBuffers(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(ArrayBuffer.isView(value), false, '报告不得含 TypedArray/Buffer');
  if (Array.isArray(value)) { for (const v of value) assertNoDenseBuffers(v, seen); return; }
  for (const v of Object.values(value)) assertNoDenseBuffers(v, seen);
}

/* ───────────────────────── F01：曲面侧凸点 vs 同盒方盒 ───────────────────────── */

test('F01 real DAT round-vs-brick: identical partBoxes, fine evidence supports the true curved part with reproducible numbers', () => {
  for (const p of ['3005', '3062b']) assertRealDat(p);
  const base = model([part('a', '3005')]);
  const truth = model([part('a', '3062b')]);

  // 方盒逐字节相同 → 方盒证据无法区分
  const boxBase = JSON.stringify(partBoxes(base.parts[0], CATALOG.parts['3005']));
  const boxTruth = JSON.stringify(partBoxes(truth.parts[0], CATALOG.parts['3062b']));
  assert.equal(boxBase, boxTruth, '3005 与 3062b 的 partBoxes 必须相同（方盒不可分）');

  // 精细三角面轮廓面积不同（有可复核数字）
  const fineBrick = fineFilledArea(base.parts[0], 0, 0);
  const fineRound = fineFilledArea(truth.parts[0], 0, 0);
  assert.ok(fineBrick !== fineRound, `精细轮廓应不同: brick=${fineBrick} round=${fineRound}`);
  assert.ok(fineRound < fineBrick, `圆件轮廓应小于方砖: round=${fineRound} brick=${fineBrick}`);

  const contexts = [0, 90, 180].map((az) => makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: `f01-${az}`, az }));
  const hypotheses = [{ id: 'H1', changes: [change('a', truth.parts[0])] }];

  const fine = compareFinePartEvidence(base, CATALOG, contexts, hypotheses);
  assert.equal(fine.ok, true, JSON.stringify(fine.errors));
  assert.equal(fine.available, true);
  assert.equal(fine.rows.length, 1);
  const row = fine.rows[0];
  // 可复核数字（本仓 96×96 / scale=0.85 / dx=dy=8）：3 个独立方向各支持，
  // 每视角 gained=180、lost=0，delta 聚合为这三视角的正增益之和。精确像素随
  // 分辨率/变换变化，故这里断言关系而非硬编码；实测 dump 见 docs/phase42-fine-geometry.md。
  assert.equal(row.support, 3);
  assert.equal(row.regress, 0);
  assert.ok(row.delta > 0 && Number.isFinite(row.delta), `delta=${row.delta}`);
  assert.equal(row.views.length, 3);
  assert.ok(row.views.every((v) => v.verdict === 'support' && v.gained > 0 && v.lost === 0 && !v.clipped));

  // 方盒证据：完全不可分（score=0 / identical-projection），证明精细几何带来新增区分力
  const boxResult = rankPartHypotheses(base, CATALOG, contexts, hypotheses);
  assert.equal(boxResult.ranked[0].score, 0);
  assert.ok(boxResult.ranked[0].reasons.includes('identical-projection'));
  assert.notEqual(row.delta, boxResult.ranked[0].score, '精细得分必须与方盒得分分开且不同');
});

/* ───────────────────────── F02：斜面方向 ───────────────────────── */

test('F02 real DAT slope direction: fine triangle silhouette differs from stepped boxes and supports the true slope', () => {
  for (const p of ['3003', '3039']) assertRealDat(p);
  const base = model([part('a', '3003')]);           // 2x2 brick
  const truth = model([part('a', '3039')]);          // 2x2 45° slope, same footprint

  // 精细 vs 方盒轮廓面积：斜面在两种表示下面积不同（step 盒 vs 平滑斜边）
  const fineSlope = fineFilledArea(truth.parts[0], 90, 0);
  const boxSlope = boxFilledArea(truth.parts[0], 90, 0);
  assert.ok(fineSlope !== boxSlope, `斜面精细/方盒轮廓应不同: fine=${fineSlope} box=${boxSlope}`);
  const fineBrick = fineFilledArea(base.parts[0], 90, 0);
  assert.ok(fineSlope < fineBrick, `斜面精细轮廓应小于方砖: slope=${fineSlope} brick=${fineBrick}`);

  const contexts = [90, 270].map((az) => makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: `f02-${az}`, az }));
  // 注：az=0 沿斜面的平侧看，轮廓与方砖相同（identical-projection）；斜面方向差异
  //     必须从 az=90 / az=270 这对相对视角验证（实测 gained=909 / 887）。
  const hypotheses = [{ id: 'SLOPE', changes: [change('a', truth.parts[0])] }];
  const fine = compareFinePartEvidence(base, CATALOG, contexts, hypotheses);
  assert.equal(fine.ok, true, JSON.stringify(fine.errors));
  assert.equal(fine.available, true);
  assert.equal(fine.rows[0].id, 'SLOPE');
  assert.ok(fine.rows[0].delta > 0, `delta=${fine.rows[0].delta}`);
  assert.ok(fine.rows[0].support >= 1);
  assert.equal(fine.rows[0].regress, 0);
  assert.ok(fine.rows[0].views.every((v) => v.verdict === 'support' && !v.clipped));
});

/* ───────────────────────── F03：遮挡 ───────────────────────── */

test('F03 occlusion: a fully hidden target change earns no support, a visible angle does', () => {
  for (const p of ['3001', '3003', '3039']) assertRealDat(p);
  // cover(2x4) 在 z=3..5（az=0 时更靠近相机）；target(2x2) 在 z=0..2 → 被完全遮挡。
  const cover = part('cover', '3001', [0, 0, 3]);
  const targetBefore = part('target', '3003', [0, 0, 0]);
  const targetAfter = part('target', '3039', [0, 0, 0]); // 同占地、不同精细轮廓（斜面）
  const base = model([cover, targetBefore]);
  const truth = model([cover, targetAfter]);

  const ctxHidden = makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: 'f03-hidden', az: 0 });
  const ctxVisible = makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: 'f03-visible', az: 90 });
  const hypotheses = [{ id: 'T', changes: [change('target', targetAfter)] }];
  const fine = compareFinePartEvidence(base, CATALOG, [ctxHidden, ctxVisible], hypotheses);
  assert.equal(fine.ok, true, JSON.stringify(fine.errors));
  const views = fine.rows[0].views;
  const hidden = views.find((v) => v.photoId === 'f03-hidden');
  const visible = views.find((v) => v.photoId === 'f03-visible');
  assert.ok(hidden, '缺隐藏视角行');
  assert.ok(visible, '缺可见视角行');
  assert.notEqual(hidden.verdict, 'support', `被遮挡视角不得给支持票: ${hidden.verdict}`);
  assert.equal(hidden.gained, 0, '被遮挡时不应有归属到目标的轮廓增益');
  assert.equal(visible.verdict, 'support', `可见角度应支持: ${visible.verdict} ${JSON.stringify(visible.reasons)}`);
  assert.ok(visible.gained > 0);
});

/* ───────────────────────── F04：确定性 / 输入不变 / 紧凑输出 ───────────────────────── */

test('F04 deterministic, input-immutable, compact: no dense buffers, paths or raw frames', () => {
  for (const p of ['3005', '3062b']) assertRealDat(p);
  const base = model([part('a', '3005')]);
  const truth = model([part('a', '3062b')]);
  const contexts = [0, 90].map((az) => makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: `f04-${az}`, az }));
  const h1 = { id: 'H1', changes: [change('a', truth.parts[0])] };
  const h2 = { id: 'H2', changes: [change('a', part('a', '3003'))] };

  const before = JSON.stringify({ base, contexts: contexts.map((c) => ({ frame: { photoId: c.frame.photoId, sha256: c.frame.sha256 } })), hs: [h1, h2] });
  const a = compareFinePartEvidence(base, CATALOG, contexts, [h1, h2]);
  const b = compareFinePartEvidence(base, CATALOG, contexts, [clone(h2), clone(h1)]); // 候选顺序打乱
  const after = JSON.stringify({ base, contexts: contexts.map((c) => ({ frame: { photoId: c.frame.photoId, sha256: c.frame.sha256 } })), hs: [h1, h2] });
  assert.equal(before, after, '输入不得被修改');
  assert.equal(JSON.stringify(a), JSON.stringify(b), '同输入（候选乱序）结果必须逐字节稳定');

  assert.equal(a.format, FINE_PART_EVIDENCE_FORMAT);
  assert.equal(a.version, FINE_PART_EVIDENCE_VERSION);
  assert.equal(a.identityAccepted, false);
  assert.equal(a.applied, 0);
  assert.ok(Array.isArray(a.limitations) && a.limitations.length === FINE_PART_LIMITATIONS.length);
  assertNoDenseBuffers(a);
  const s = JSON.stringify(a);
  assert.ok(!s.includes('catalog/') && !s.includes('.dat') && !s.includes(ROOT), '报告不得带出路径/原始帧');
});

/* ───────────────────────── F05：重复帧与同向视角去重 ───────────────────────── */

test('F05 duplicate SHA and near-same direction do not inflate votes', () => {
  for (const p of ['3005', '3062b']) assertRealDat(p);
  const base = model([part('a', '3005')]);
  const truth = model([part('a', '3062b')]);
  const t = { scale: 0.85, dx: 8, dy: 8, roll: 0 };

  // 三个视角：az=0、az=5（同向）、az=90（独立）；前两个共享 SHA → 全部并为一个独立组
  const c0 = makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: 'f05-a', sha256: sha64('dup'), az: 0, transform: t });
  const c1 = makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: 'f05-b', sha256: sha64('dup'), az: 5, transform: t });
  const c2 = makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: 'f05-c', az: 90, transform: t });
  const hypotheses = [{ id: 'H1', changes: [change('a', truth.parts[0])] }];
  const fine = compareFinePartEvidence(base, CATALOG, [c0, c1, c2], hypotheses);
  assert.equal(fine.ok, true, JSON.stringify(fine.errors));
  assert.equal(fine.stats.independentViewGroups, 2, 'az0/az5/SHA重复应合并为 1 组，加 az90 共 2 组');
  assert.ok(fine.stats.duplicateShaViews >= 1);
  assert.equal(fine.rows[0].support, 2, '3 个视角最多 2 票');
  assert.equal(fine.rows[0].views.length, 3, '逐视角行仍完整保留（不丢回退）');
});

/* ───────────────────────── F06：缺 DAT / 预算 / 空候选 / 空上下文 ───────────────────────── */

test('F06 missing DAT, budget truncation, empty candidates and missing contexts are observable and abstain', () => {
  assertRealDat('3005');
  const base = model([part('a', '3005')]);
  const truth = model([part('a', '3062b')]);
  const contexts = [0, 90].map((az) => makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: `f06-${az}`, az }));

  // (a) 预算截断
  const many = [1, 2, 3, 4].map((i) => ({ id: `H${i}`, changes: [change('a', part('a', i === 1 ? '3062b' : '3003'))] }));
  const trunc = compareFinePartEvidence(base, CATALOG, contexts, many, { maxCandidates: 2 });
  assert.equal(trunc.ok, true);
  assert.equal(trunc.available, false, '截断时不可声称结论');
  assert.equal(trunc.rows.length, 2);
  assert.equal(trunc.stats.truncated, true);
  assert.ok(trunc.warnings.some((w) => w.code === 'candidates-truncated'));

  // (b) 空候选
  const empty = compareFinePartEvidence(base, CATALOG, contexts, []);
  assert.equal(empty.ok, true);
  assert.equal(empty.available, false);
  assert.equal(empty.rows.length, 0);

  // (c) 空上下文
  const noCtx = compareFinePartEvidence(base, CATALOG, [], [{ id: 'H1', changes: [change('a', truth.parts[0])] }]);
  assert.equal(noCtx.ok, true);
  assert.equal(noCtx.available, false);
  assert.ok(noCtx.warnings.some((w) => w.code === 'no-contexts'));
});

test('F06b candidate with a catalog def but no local DAT is skipped with a warning, not silently scored', () => {
  assertRealDat('3005');
  const base = model([part('a', '3005')]);
  const truth = model([part('a', '3062b')]);
  const contexts = [0, 90].map((az) => makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: `f06b-${az}`, az }));
  const catalog = {
    ...CATALOG,
    parts: { ...CATALOG.parts, '99999-no-dat': { size: [1, 1], h: 3, kind: 'brick' } },
  };
  const hs = [
    { id: 'OK', changes: [change('a', truth.parts[0])] },
    { id: 'NODAT', changes: [change('a', part('a', '99999-no-dat'))] },
  ];
  const fine = compareFinePartEvidence(base, catalog, contexts, hs);
  assert.equal(fine.ok, true);
  assert.ok(fine.warnings.some((w) => w.code === 'candidate-geometry-unavailable'));
  assert.equal(fine.rows.length, 1);
  assert.equal(fine.rows[0].id, 'OK');
  assert.ok(fine.stats.candidatesSkipped.some((s) => s.id === 'NODAT' && s.reason === 'missing-dat'));
});

/* ───────────────────────── F07：防裁切 ───────────────────────── */

test('F07 anti-cropping: moving the target off-canvas is clipped and cannot earn support', () => {
  assertRealDat('3005');
  const base = model([part('a', '3005')]);
  const truth = model([part('a', '3005')]);            // 照片 = 基线（无真实改进）
  const contexts = [0, 90].map((az) => makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: `f07-${az}`, az }));
  // 把目标搬到远离两个相机轴的位置（x 与 z 都远离）→ 投影越界 → 不得因为
  // 「掩膜变小接近照片」而得分。az=0 看 x，az=90 看 z，两者都越界。
  const moved = part('a', '3005', [50, 0, 50]);
  const fine = compareFinePartEvidence(base, CATALOG, contexts, [{ id: 'OFF', changes: [change('a', moved)] }]);
  assert.equal(fine.ok, true, JSON.stringify(fine.errors));
  const views = fine.rows[0].views;
  assert.ok(views.every((v) => v.clipped), '越界视角必须标记 clipped');
  assert.ok(views.every((v) => v.verdict !== 'support'), '越界不得判支持');
  assert.equal(fine.rows[0].support, 0);
});

/* ───────────────────────── F08：非法输入 fail-closed ───────────────────────── */

test('F08 invalid hypothesis metadata and unsupported static poses fail closed', () => {
  assertRealDat('3005');
  const base = model([part('a', '3005')]);
  const truth = model([part('a', '3062b')]);
  const contexts = [0, 90].map((az) => makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: `f08-${az}`, az }));

  const recolored = { ...truth.parts[0], color: 4 };
  const colorRes = compareFinePartEvidence(base, CATALOG, contexts, [{ id: 'BAD', changes: [change('a', recolored)] }]);
  assert.equal(colorRes.ok, false);
  assert.equal(colorRes.available, false);
  assert.ok(colorRes.errors.some((e) => e.code === 'hypothesis-recolor-forbidden'));

  const renamed = { ...truth.parts[0], id: 'other' };
  const idRes = compareFinePartEvidence(base, CATALOG, contexts, [{ id: 'BAD', changes: [change('a', renamed)] }]);
  assert.equal(idRes.ok, false);
  assert.ok(idRes.errors.some((e) => e.code === 'hypothesis-mutates-id'));

  const angled = { ...base, subassemblies: [{ id: 's', parts: ['a'], restAngle: 30, pivot: [0, 0, 0], axis: [0, 1, 0] }] };
  assert.ok(unsupportedPoseReasons(angled).length > 0);
  const poseRes = compareFinePartEvidence(angled, CATALOG, contexts, [{ id: 'H1', changes: [change('a', truth.parts[0])] }]);
  assert.equal(poseRes.ok, false);
  assert.ok(poseRes.errors.some((e) => e.code === 'unsupported-pose'));
});

test('F08b malformed contexts and maxCandidates fail closed; thresholds are documented', () => {
  assertRealDat('3005');
  const base = model([part('a', '3005')]);
  const truth = model([part('a', '3062b')]);
  const bad = compareFinePartEvidence(base, CATALOG, 'not-an-array', [{ id: 'H1', changes: [change('a', truth.parts[0])] }]);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.code === 'invalid-contexts' || e.code === 'invalid-context'));
  const badBudget = compareFinePartEvidence(base, CATALOG, [], [], { maxCandidates: 999 });
  assert.equal(badBudget.ok, false);
  assert.ok(badBudget.errors.some((e) => e.code === 'invalid-max-candidates'));
  assert.equal(FINE_PART_THRESHOLDS.maxCandidates, 8);
  assert.ok(FINE_PART_THRESHOLDS.hardMaxCandidates >= 8);
});

/* ───────────────────── F09：注入 resolver 实测 DAT 子文件缺失 ───────────────────── */

test('F09 injected resolver with missing stud subfiles: incomplete DAT is rejected, no silent fallback, no path leak', () => {
  assertRealDat('3001');
  const full = createResolver();
  const broken = (name) => (/stud/i.test(name) ? null : full(name));
  const p = part('a', '3001');

  // 基线对照：完整 resolver → 700 三角面，错误计数全 0
  const builtFull = buildPart({ partId: '3001', color: 1, def: CATALOG.parts['3001'], resolve: full });
  const fullTris = Object.values(builtFull.groups).reduce((n, arr) => n + arr.length / 9, 0);
  assert.equal(fullTris, 700, '完整 3001 DAT 应有 700 三角面');
  assert.equal(builtFull.stats.missingFiles, 0);

  // 残缺 resolver：buildPart 自己报 missingFiles=11、只有 28 三角面
  const builtBroken = buildPart({ partId: '3001', color: 1, def: CATALOG.parts['3001'], resolve: broken });
  const brokenTris = Object.values(builtBroken.groups).reduce((n, arr) => n + arr.length / 9, 0);
  assert.equal(builtBroken.stats.missingFiles, 11, '注入 resolver 缺 stud 子文件应报告 missingFiles=11');
  assert.equal(brokenTris, 28, '残缺 3001 只剩 28 三角面');
  assert.ok(brokenTris < fullTris / 10, '残缺几何必须显著少于完整几何');

  // provider 必须给出明确 reason，且不带三角面（不再静默当完整）
  const provider = createFineGeometryProvider(CATALOG, { resolve: broken });
  const w = provider.worldTrianglesFor(p);
  assert.ok(!w.triangles, '残缺 DAT 不得产出三角面');
  assert.equal(w.reason, 'ldraw-missing-subfiles');
  assert.equal(w.stats.missingFiles, 11);
  // reason 与 stats 只含通用码与数字，不含 DAT 文件名/路径
  const report = JSON.stringify({ reason: w.reason, stats: w.stats });
  assert.ok(!/stud[0-9]*\.dat/i.test(report), '报告不得带出缺失文件名');
  assert.ok(!report.includes('catalog/') && !report.includes('.dat'));

  // 端到端：注入的残缺 resolver 让基线失败，available=false，错误码通用
  const truth = model([part('a', '3003')]);
  const base = model([part('a', '3001')]);
  const contexts = [0, 90].map((az) => makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: `f09-${az}`, az }));
  const hs = [{ id: 'H1', changes: [change('a', truth.parts[0])] }];
  const endToEnd = compareFinePartEvidence(base, CATALOG, contexts, hs, { resolve: broken });
  assert.equal(endToEnd.ok, false);
  assert.equal(endToEnd.available, false);
  assert.equal(endToEnd.rows.length, 0, '基线几何不可用时不得产出任何支持票行');
  assert.ok(endToEnd.errors.some((e) => e.code === 'baseline-dat-missing'));
  const s = JSON.stringify(endToEnd);
  assert.ok(!s.includes('stud.dat') && !s.includes('.dat') && !s.includes('catalog/'), '端到端报告不得泄露路径');
});

test('F09b candidate with a top-level DAT referencing a missing subfile is skipped, never earns support', () => {
  assertRealDat('3005');
  const full = createResolver();
  const brokenDat = '1 16 0 0 0 1 0 0 0 1 0 0 0 1 missing-subfile.dat\n4 16 0 0 0 10 0 0 10 0 0 10';
  const broken = (name) => {
    if (/broken-part/i.test(name)) return brokenDat;
    if (/missing-subfile/i.test(name)) return null;
    return full(name);
  };
  const catalog = {
    ...CATALOG,
    parts: { ...CATALOG.parts, 'broken-part': { size: [1, 1], h: 3, kind: 'brick' } },
  };
  const base = model([part('a', '3005')]);
  const truth = model([part('a', '3062b')]);
  const contexts = [0, 90].map((az) => makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: `f09b-${az}`, az }));
  const hs = [
    { id: 'GOOD', changes: [change('a', truth.parts[0])] },
    { id: 'BROKEN', changes: [change('a', part('a', 'broken-part'))] },
  ];
  const res = compareFinePartEvidence(base, catalog, contexts, hs, { resolve: broken });
  assert.equal(res.ok, true, '候选残缺不应该是全局错误');
  assert.ok(res.warnings.some((w) => w.code === 'candidate-geometry-unavailable'));
  assert.equal(res.rows.length, 1, '残缺候选被跳过，不产生行');
  assert.equal(res.rows[0].id, 'GOOD');
  assert.ok(res.stats.candidatesSkipped.some((s) => s.id === 'BROKEN' && s.reason === 'ldraw-missing-subfiles'));
  const s = JSON.stringify(res);
  assert.ok(!s.includes('missing-subfile.dat') && !s.includes('catalog/'), '不得泄露缺失子文件名/路径');
});

/* ───────────────────── F10：侧装/SNOT 世界变换与 localToWorld 对齐 ───────────────────── */

test('F10 real 11211 side-stud and 3023 side-mount world triangles match canonical localToWorld (not self-check)', () => {
  const provider = createFineGeometryProvider(CATALOG);
  const poses = [
    { at: [0, 0, 0], rot: 0, up: '+y', snot: 0 },
    { at: [2, 1, 3], rot: 90, up: '+x', snot: 2 },
    { at: [1, 4, 2], rot: 180, up: '-z', snot: 1 },
    { at: [3, 0, 1], rot: 270, up: '-y', snot: 3 },
  ];
  for (const partId of ['11211', '3023']) {
    assertRealDat(partId);
    const def = CATALOG.parts[partId];
    for (const pose of poses) {
      const p = { id: 'x', part: partId, color: 1, ...pose, step: 1 };
      const local = provider.localTrianglesFor(p);
      const world = provider.worldTrianglesFor(p);
      assert.equal(world.reason, null, `${partId} ${JSON.stringify(pose)} 应有完整几何`);
      assert.equal(world.triangles.length, local.triangles.length);
      let maxErr = 0;
      for (let i = 0; i + 8 < local.triangles.length; i += 9) {
        for (let k = 0; k < 3; k++) {
          const lx = local.triangles[i + k * 3];
          const ly = local.triangles[i + k * 3 + 1];
          const lz = local.triangles[i + k * 3 + 2];
          const expected = localToWorld(p, def, lx, ly, lz);
          maxErr = Math.max(maxErr,
            Math.abs(expected[0] - world.triangles[i + k * 3]),
            Math.abs(expected[1] * 0.4 - world.triangles[i + k * 3 + 1]),
            Math.abs(expected[2] - world.triangles[i + k * 3 + 2]));
        }
      }
      assert.ok(maxErr < 1e-6, `${partId} ${JSON.stringify(pose)} 世界变换与 localToWorld 偏差 ${maxErr} 应 <1e-6`);
    }
    // 不同 up/rot/snot 必须产生不同世界几何（防止「同一实现自我验证」的恒等假阳性）
    const a = provider.worldTrianglesFor({ id: 'x', part: partId, color: 1, ...poses[0], step: 1 }).triangles;
    const b = provider.worldTrianglesFor({ id: 'x', part: partId, color: 1, ...poses[1], step: 1 }).triangles;
    assert.notDeepEqual(Array.from(a.slice(0, 9)), Array.from(b.slice(0, 9)), `${partId} 侧装位姿必须改变世界坐标`);
  }
});

/* ───────────────────── F11：预算不能经 thresholds 放大 ───────────────────── */

test('F11 options.thresholds cannot amplify hardMaxCandidates or geometry budgets', () => {
  assertRealDat('3005');
  const base = model([part('a', '3005')]);
  const truth = model([part('a', '3062b')]);
  const contexts = [0, 90].map((az) => makeFineContextPair({ baselineModel: base, truthModel: truth, photoId: `f11-${az}`, az }));

  // hardMaxCandidates 不可覆盖：100 个候选 + thresholds.hardMaxCandidates=1000 仍被拒
  const many = [1, 2, 3, 4, 5].map((i) => ({ id: `H${i}`, changes: [change('a', truth.parts[0])] }));
  const amp = compareFinePartEvidence(base, CATALOG, contexts, many, {
    maxCandidates: 100,
    thresholds: { hardMaxCandidates: 1000, maxCandidates: 500, maxTrianglesPerPart: 9999999,
      maxTrianglesPerModel: 99999999, maxParts: 99999, maxContexts: 9999 },
  });
  assert.equal(amp.ok, false);
  assert.ok(amp.errors.some((e) => e.code === 'invalid-max-candidates'));

  // 判定阈值可覆盖，但预算字段必须被收紧到硬上限
  const tuned = compareFinePartEvidence(base, CATALOG, contexts, [{ id: 'H1', changes: [change('a', truth.parts[0])] }], {
    thresholds: { hardMaxCandidates: 1000, maxTrianglesPerPart: 9999999, maxTrianglesPerModel: 99999999,
      maxParts: 99999, maxCachedLocalParts: 99999, maxContexts: 9999, maxChangesPerHypothesis: 99,
      minSupportNetPixels: 2 },
  });
  assert.equal(tuned.ok, true, JSON.stringify(tuned.errors));
  assert.equal(tuned.stats.limits.hardMaxCandidates, FINE_PART_THRESHOLDS.hardMaxCandidates);
  assert.equal(tuned.stats.limits.maxTrianglesPerPart, FINE_PART_THRESHOLDS.maxTrianglesPerPart);
  assert.equal(tuned.stats.limits.maxTrianglesPerModel, FINE_PART_THRESHOLDS.maxTrianglesPerModel);
  assert.equal(tuned.stats.limits.maxParts, FINE_PART_THRESHOLDS.maxParts);
  assert.equal(tuned.stats.limits.maxContexts, FINE_PART_THRESHOLDS.maxContexts);
  assert.equal(tuned.stats.limits.maxChangesPerHypothesis, FINE_PART_THRESHOLDS.maxChangesPerHypothesis);
  assert.equal(tuned.stats.limits.maxCachedLocalParts, FINE_PART_THRESHOLDS.maxCachedLocalParts);
});

test('F09c malformed DAT lines also fail closed with a generic reason and numeric count only', () => {
  assertRealDat('3005');
  const full = createResolver();
  // 一条 type=99 的非法行 → parseLine 返回 null → stats.malformed=1
  const badText = '0 test\n1 99 bad line\n3 16 0 0 0 1 0 0 1 0 0\n';
  const bad = (name) => (/3005\.dat/i.test(name) ? badText : full(name));
  const p = part('x', '3005');
  const w = createFineGeometryProvider(CATALOG, { resolve: bad }).worldTrianglesFor(p);
  assert.ok(!w.triangles);
  assert.equal(w.reason, 'ldraw-malformed-lines');
  assert.equal(w.stats.malformed, 1);
  const s = JSON.stringify(w);
  assert.ok(!s.includes('.dat') && !s.includes('bad line'), 'reason/stats 不得携带 DAT 内容或文件名');
});
